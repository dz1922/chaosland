// one "save thesis" = write file, add, commit (04b §3: 每次保存自动提交一次, isomorphic-git)
import fs from 'node:fs';
import git from 'isomorphic-git';
const dir = process.argv[2], loops = Number(process.argv[3] ?? 1);
if (!fs.existsSync(dir + '/.git')) { fs.mkdirSync(dir + '/theses', { recursive: true }); await git.init({ fs, dir, defaultBranch: 'main' }); }
for (let i = 0; i < loops; i++) {
  fs.writeFileSync(`${dir}/theses/NVDA.md`, `---\ninstrument: NVDA\n---\n## 为什么买\n第 ${Date.now()}-${i} 版 ` + 'x'.repeat(2000) + '\n');
  await git.add({ fs, dir, filepath: 'theses/NVDA.md' });
  await git.commit({ fs, dir, message: 'save', author: { name: 'chaosland', email: 'local@invalid' } });
}
