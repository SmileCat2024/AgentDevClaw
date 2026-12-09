import { BasicAgent } from '@agentdevjs/core';

/**
 * thread 事件回执夹具（test/runtime-thread-event-receipt.test.js）。
 *
 * 哑装配：不挂业务 feature，模型是脚本化的确定性替身（返回一句文本），
 * 让真实 run-prebuilt-agent 走完一轮完整 call——callStarted 上报
 * turn.started，callFinished 上报 item.completed（agent_message）与
 * turn.completed。夹具本身不复制任何上报逻辑：上报全在宿主脚本里。
 */
export default class ThreadEventProbeAgent extends BasicAgent {
  constructor(options) {
    super({
      ...options,
      llm: {
        modelName: 'fixture',
        async chat() {
          return { content: 'thread event probe reply' };
        },
      },
    });
  }
}
