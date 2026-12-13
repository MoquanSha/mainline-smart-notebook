const { execFile } = require("node:child_process");
function createProfileManager(root) {
  // Serialize registry transactions even when multiple renderer requests arrive together.
  let queue = Promise.resolve();
  const manager = { root };
  for (const name of ["registerProfile","listProfiles","getProfile","setActive","getActive","clearActive"]) {
    manager[name] = input => {
      const next = queue.then(() => new Promise((resolve, reject) => {
        const child = execFile(process.env.MAINLINE_HOST, ["profile", name], {
          windowsHide: true, encoding: "utf8", maxBuffer: 8 * 1024 * 1024
        }, (err, stdout, stderr) => {
          if (err) return reject(new Error(stderr.trim() || "无法读取账号资料"));
          try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
        });
        child.stdin.end(JSON.stringify(input ?? null));
      }));
      queue = next.catch(() => {});
      return next;
    };
  }
  return manager;
}
module.exports = { createProfileManager };
