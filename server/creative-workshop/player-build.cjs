// Run only in a workshop-owned child, never import project dependencies into Claw.
const {createRequire} = require('node:module');
const {join} = require('node:path');
const {writeFileSync} = require('node:fs');
const project = createRequire(join(process.cwd(),'package.json'));
const build = project('esbuild').buildSync({
  stdin:{resolveDir:process.cwd(), loader:'tsx', contents:`
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {Player} from '@remotion/player';
    import {composition as c} from './src/Root';
    if (!c || c.calculateMetadata) throw new Error('Preview requires a static composition export');
    createRoot(document.getElementById('player')).render(<Player numberOfSharedAudioTags={0} component={c.component}
      inputProps={c.defaultProps ?? {}} durationInFrames={c.durationInFrames} fps={c.fps}
      compositionWidth={c.width} compositionHeight={c.height} controls style={{width:'100%',height:'100%'}}/>);`},
  bundle:true, write:false, minify:true, jsx:'automatic', outfile:'player.js', define:{'process.env.NODE_ENV':'"production"'},
});
writeFileSync(process.argv[2],JSON.stringify(build.outputFiles.map(output=>({css:output.path.endsWith('.css'),text:output.text}))));
