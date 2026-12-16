const { app, utilityProcess } = require('electron');
const path = require('node:path');
app.whenReady().then(async () => {
  console.log('electron', process.versions.electron);
  for (const stdio of [['pipe', 'pipe', 'pipe'], ['ignore', 'pipe', 'pipe'], 'pipe']) {
    try {
      const c = utilityProcess.fork(path.join(__dirname, 'child.cjs'), [], { stdio });
      console.log(JSON.stringify(stdio), '-> forked; child.stdin =', typeof c.stdin, '| child.stdout =', typeof c.stdout);
      c.kill();
    } catch (e) { console.log(JSON.stringify(stdio), '-> THROWS:', e.message); }
  }
  app.quit();
});
