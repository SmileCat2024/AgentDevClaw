---------------------------- MODULE BoardReadCache ----------------------------
(* 看板读缓存的写入失效协议（WorkThreadBoard 的 _stateCache / _summaryCache）。    *)
(*                                                                              *)
(* 一个看板文件、ReaderCount 个读方、一个写方（mutate：先读后写，至多 MaxWrites 次）、        *)
(* 可选的外部修改方（至多 MaxExt 次直接改写文件）。                                      *)
(* 每个 await 拆成两步：系统调用的物理完成（线程池）与 JS 续体（主线程），          *)
(* 两步之间别的进程可以插进来。                                                   *)
(*                                                                              *)
(* 模型内恒成立的前提：文件戳与内容版本一一对应（内容一变、戳必变）。这是           *)
(* mtime+size 失效口径自身的假设；戳复用（粗粒度时间戳、伪造 mtime）不建模。        *)
(* 不建模：读文件失败与解析失败（只摘条目、不新增）、外部删除文件、写入失败、       *)
(* 多个写方（实现按线程加锁串行）、批量读取的目录预筛。两份缓存（完整状态与         *)
(* 摘要）同戳、一同失效，合并为一个 cache 变量。                                  *)
(*                                                                              *)
(* 这是诊断工具，不是产品契约。模型通过不等于生产实现已被证明。                    *)
(******************************************************************************)
EXTENDS Integers, FiniteSets

CONSTANT Mode, External, ReaderCount, MaxWrites, MaxExt

(* 方案开关                                                                    *)
(*   unvalidated  写后摘条目，读取不校验（修复前）                               *)
(*   restat      读完文件再查一次文件戳，戳变了不缓存                             *)
(*   flag        写入进行中置标志，读方看到标志不缓存                             *)
(*   generation  写入后代际校验（采用的方案）                                     *)
(*   no-drop     generation 的变异：写后推进代际，但不摘条目                      *)
(*   no-bump     generation 的变异：写后摘条目，但不推进代际                      *)
RestatEnabled == Mode = "restat"
GenEnabled == Mode \in {"generation", "no-drop", "no-bump"}
FlagEnabled == Mode = "flag"
DropEnabled == Mode # "no-drop"
BumpEnabled == Mode \in {"generation", "no-drop"}

OwnVersions == 1..MaxWrites + 1           \* 本类写入产生的内容版本：初始内容占一两个，之后每写一次加一
ExtVersions == 101..100 + MaxExt           \* 外部修改产生的内容版本，与本类版本不相交
DiskValues == {0} \cup OwnVersions \cup ExtVersions     \* 0 = 文件不存在

Readers == 1..ReaderCount
Writer == ReaderCount + 1
Procs == Readers \cup {Writer}

NoEntry == [stamp |-> 0, value |-> 0, ownAtStat |-> 0]
ReadingPhases == {"statPhys", "statDone", "readPhys", "readDone", "restatPhys", "restatDone"}

(* 状态的含义                                                                  *)
(*   disk        文件当前的内容版本；0 表示文件不存在                             *)
(*   cache       读缓存：NoEntry 表示没有条目；条目的 stamp 是入缓存时认定的        *)
(*               文件戳，value 是读到的内容，ownAtStat 是读方 stat 时已物理完成       *)
(*               的本类写入次数                                                      *)
(*   gen         写入代际：本类每完成一次写入加一                                  *)
(*   writing     flag 方案的「写入进行中」标志                                    *)
(*   pc[p]       进程 p 的下一步；写方的下一轮写入从 idle 重新开始读                 *)
(*   obs[p]      p 的 stat 结果；obs2[p] 是 restat 方案第二次 stat 的结果            *)
(*   val[p]      p 读到的内容                                                     *)
(*   g[p]        p 在读取起点记下的写入代际                                        *)
(*   seen[p]     p 本轮读取期间磁盘上存在过的内容                                  *)
(*   bad         是否出现过「读到的内容在读取期间从未上过盘」                        *)
VARIABLE disk, cache, gen, writing, cycles, wNext, ext, bad,
          pc, obs, val, obs2, g, ownAtStat, seen
vars == <<disk, cache, gen, writing, cycles, wNext, ext, bad,
          pc, obs, val, obs2, g, ownAtStat, seen>>

\* 已物理完成（文件已换成新内容）的本类写入次数；写方续体执行完之前比 cycles 多一。
OwnPhys == cycles + IF pc[Writer] = "writeCont" THEN 1 ELSE 0

Reading(p) == pc[p] \in ReadingPhases
\* 读取收尾后转去哪：写方的内部读接着写盘，读方结束。
AfterRead(p) == IF p = Writer THEN (IF FlagEnabled THEN "flagSet" ELSE "renamePhys") ELSE "done"
\* 读取是否允许把结果放进缓存。
MayStore(p) ==
  /\ (~RestatEnabled \/ obs2[p] = obs[p])
  /\ (~GenEnabled \/ g[p] = gen)
  /\ (~FlagEnabled \/ ~writing)
\* 磁盘内容变成 d：正在进行的读取把新内容记入「读取期间存在过的内容」。
DiskChange(d) == seen' = [p \in Procs |-> IF Reading(p) THEN seen[p] \cup {d} ELSE seen[p]]
\* 写盘之后的续体：摘条目与推进代际在同一段同步代码里。
SettleWrite ==
  /\ cache' = IF DropEnabled THEN NoEntry ELSE cache
  /\ gen' = IF BumpEnabled THEN gen + 1 ELSE gen
  /\ writing' = FALSE

Init ==
  /\ disk \in {0, 1}
  /\ cache = NoEntry
  /\ gen = 0 /\ writing = FALSE /\ cycles = 0 /\ ext = 0 /\ bad = FALSE
  /\ wNext = disk + 1
  /\ pc = [p \in Procs |-> "idle"]
  /\ obs = [p \in Procs |-> 0]
  /\ val = [p \in Procs |-> 0]
  /\ obs2 = [p \in Procs |-> 0]
  /\ g = [p \in Procs |-> 0]
  /\ ownAtStat = [p \in Procs |-> 0]
  /\ seen = [p \in Procs |-> {}]

\* 读取起点（同步代码）：先记下写入代际，之后才发起 stat。
StartRead(p) ==
  /\ pc[p] = "idle"
  /\ p # Writer \/ cycles < MaxWrites
  /\ pc' = [pc EXCEPT ![p] = "statPhys"]
  /\ g' = [g EXCEPT ![p] = gen]
  /\ seen' = [seen EXCEPT ![p] = {disk}]
  /\ UNCHANGED <<disk, cache, gen, writing, cycles, wNext, ext, bad, obs, val, obs2, ownAtStat>>

\* stat 的物理完成（线程池）。
StatPhys(p) ==
  /\ pc[p] = "statPhys"
  /\ obs' = [obs EXCEPT ![p] = disk]
  /\ ownAtStat' = [ownAtStat EXCEPT ![p] = OwnPhys]
  /\ pc' = [pc EXCEPT ![p] = "statDone"]
  /\ UNCHANGED <<disk, cache, gen, writing, cycles, wNext, ext, bad, g, seen, val, obs2>>

\* stat 之后的续体（主线程）：文件不在就摘条目；戳对得上就命中；否则读文件。
\* 命中返回的是缓存里的内容，它必须是本次读取期间磁盘上存在过的内容。
StatCont(p) ==
  /\ pc[p] = "statDone"
  /\ UNCHANGED <<disk, gen, writing, cycles, wNext, ext, g, obs, val, obs2, ownAtStat>>
  /\ IF obs[p] = 0 THEN
       /\ cache' = NoEntry
       /\ bad' = bad
       /\ pc' = [pc EXCEPT ![p] = AfterRead(p)]
       /\ seen' = [seen EXCEPT ![p] = {}]
     ELSE IF cache # NoEntry /\ cache.stamp = obs[p] THEN
       /\ cache' = cache
       /\ bad' = bad \/ cache.value \notin seen[p]
       /\ pc' = [pc EXCEPT ![p] = AfterRead(p)]
       /\ seen' = [seen EXCEPT ![p] = {}]
     ELSE
       /\ cache' = cache
       /\ bad' = bad
       /\ pc' = [pc EXCEPT ![p] = "readPhys"]
       /\ seen' = seen

\* 读文件的物理完成（线程池）。
ReadPhys(p) ==
  /\ pc[p] = "readPhys"
  /\ val' = [val EXCEPT ![p] = disk]
  /\ pc' = [pc EXCEPT ![p] = "readDone"]
  /\ UNCHANGED <<disk, cache, gen, writing, cycles, wNext, ext, bad, g, seen, obs, obs2, ownAtStat>>

\* 放缓存（主线程，读取的收尾）：校验通过才放，放与校验之间不让出。
StoreResult(p) ==
  /\ IF MayStore(p) THEN cache' = [stamp |-> obs[p], value |-> val[p], ownAtStat |-> ownAtStat[p]]
     ELSE cache' = cache
  /\ pc' = [pc EXCEPT ![p] = AfterRead(p)]
  /\ seen' = [seen EXCEPT ![p] = {}]

\* 读文件之后的续体（主线程）：解析通过后放缓存。restat 方案在这里再 await 一次 stat。
ReadCont(p) ==
  /\ pc[p] = "readDone"
  /\ UNCHANGED <<disk, gen, writing, cycles, wNext, ext, bad, g, obs, val, obs2, ownAtStat>>
  /\ IF RestatEnabled THEN
       /\ cache' = cache
       /\ pc' = [pc EXCEPT ![p] = "restatPhys"]
       /\ seen' = seen
     ELSE
       /\ StoreResult(p)

RestatPhys(p) ==
  /\ pc[p] = "restatPhys"
  /\ obs2' = [obs2 EXCEPT ![p] = disk]
  /\ pc' = [pc EXCEPT ![p] = "restatDone"]
  /\ UNCHANGED <<disk, cache, gen, writing, cycles, wNext, ext, bad, g, seen, obs, val, ownAtStat>>

\* 复核 stat 之后的续体（主线程）：到这里与放缓存之间不再让出。
StoreCont(p) ==
  /\ pc[p] = "restatDone"
  /\ StoreResult(p)
  /\ UNCHANGED <<disk, gen, writing, cycles, wNext, ext, bad, g, obs, val, obs2, ownAtStat>>

\* flag 方案：写方发起写盘之前（同步代码）置标志。
FlagSet ==
  /\ pc[Writer] = "flagSet"
  /\ writing' = TRUE
  /\ pc' = [pc EXCEPT ![Writer] = "renamePhys"]
  /\ UNCHANGED <<disk, cache, gen, cycles, wNext, ext, bad, g, seen, obs, val, obs2, ownAtStat>>

\* 改名的物理完成（线程池）：文件在这一步换成新内容。
RenamePhys ==
  /\ pc[Writer] = "renamePhys"
  /\ disk' = wNext
  /\ wNext' = wNext + 1
  /\ pc' = [pc EXCEPT ![Writer] = "writeCont"]
  /\ DiskChange(wNext)
  /\ UNCHANGED <<cache, gen, writing, cycles, ext, bad, g, obs, val, obs2, ownAtStat>>

\* 写盘之后的续体（主线程）。
WriteCont ==
  /\ pc[Writer] = "writeCont"
  /\ cycles' = cycles + 1
  /\ pc' = [pc EXCEPT ![Writer] = IF cycles + 1 < MaxWrites THEN "idle" ELSE "done"]
  /\ SettleWrite
  /\ UNCHANGED <<disk, wNext, ext, bad, g, seen, obs, val, obs2, ownAtStat>>

\* 外部修改：别的进程或宿主代码直接改写文件。
ExtWrite ==
  /\ External /\ ext < MaxExt
  /\ disk' = 100 + ext + 1
  /\ ext' = ext + 1
  /\ DiskChange(100 + ext + 1)
  /\ UNCHANGED <<cache, gen, writing, cycles, wNext, bad, pc, g, obs, val, obs2, ownAtStat>>

\* 全部进程结束后的停顿是正常行为，不算死锁；只有一部分进程停在半路、
\* 又没有任何动作可做才是死锁（TLC 的死锁检查对后者仍然有效）。
AllDone == \A p \in Procs : pc[p] = "done"
Rest == AllDone /\ UNCHANGED vars

Next == (\E p \in Procs :
            StartRead(p) \/ StatPhys(p) \/ StatCont(p) \/ ReadPhys(p)
            \/ ReadCont(p) \/ RestatPhys(p) \/ StoreCont(p))
    \/ FlagSet \/ RenamePhys \/ WriteCont \/ ExtWrite
    \/ Rest

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ disk \in DiskValues
  /\ cache \in {NoEntry}
       \cup {[stamp |-> s, value |-> v, ownAtStat |-> o] :
              s \in OwnVersions \cup ExtVersions, v \in OwnVersions \cup ExtVersions, o \in 0..MaxWrites}
  /\ gen \in 0..MaxWrites /\ cycles \in 0..MaxWrites
  /\ wNext \in 1..MaxWrites + 2 /\ ext \in 0..MaxExt

\* 读取结果必须是读取期间磁盘上存在过的内容（所有方案都应成立）。
NoBadRead == ~bad

\* 改名已物理完成、写方续体还没执行的那一步，条目短暂落后于文件是免不了的；
\* 所以只要求续体执行完之后不留失效条目。
WriteSettled == pc[Writer] # "writeCont"

\* 写方续体执行完之后，缓存里要么没有条目，要么条目的戳就是文件当前的戳。
\* 没有外部修改方时，失效条目只可能来自本类写入，所以这条就是修复目标。
NoStaleEntrySurvivesWrite ==
  WriteSettled => (cache = NoEntry \/ cache.stamp = disk)

\* 有外部修改方时的修复目标：条目的 stat 之后完成过本类写入的，失效了就是本类的责任；
\* stat 之后没有完成过本类写入的条目若已失效，只可能来自外部修改，本类观察不到，不要求。
NoOwnWriteLeavesStaleEntry ==
  WriteSettled => (cache = NoEntry \/ cache.stamp = disk \/ cache.ownAtStat = OwnPhys)

\* 更强的探针：任何时刻条目都如实标注（value 就是它认定的那个戳对应的内容）。
EntryTruthfullyLabeled == cache = NoEntry \/ cache.value = cache.stamp
===============================================================================
