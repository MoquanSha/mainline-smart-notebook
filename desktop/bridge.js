// Injected only into this window's current loopback origin.
const call = async (method, ...args) => {
  const r = await fetch("/__desktop", {method:"POST", headers:{
    "Content-Type":"application/json", "X-Notebook-Window":key
  }, body:JSON.stringify({method,args})});
  const data = await r.json();
  if (!r.ok || data.error) throw new Error(data.error || "账号状态已改变");
  return data.value;
};
const methods = (group, names) => Object.fromEntries(Object.entries(names).map(([key, action]) =>
  [key,(...args)=>call(group+":"+action,...args)]));
const accounts = {list:"list",current:"current"};
if (account) Object.assign(accounts, {activate:"activate",startLogin:"login-start",completeLogin:"login-complete",cancelLogin:"login-cancel",createTest:"create-test"});
else Object.assign(accounts,{switchAccount:"switch",logout:"logout"});
window.mainlineAccounts = methods("profile",accounts);
if (!account) {
  window.mainlineCloud = methods("cloud",{pair:"pair",sync:"sync",status:"status",disconnect:"disconnect"});
  window.mainlineCloud.onRemoteApplied = listener => {
    const fn = e => listener(e.detail); addEventListener("notebook-remote",fn);
    return () => removeEventListener("notebook-remote",fn);
  };
  window.mainlineHome = methods("home",{status:"status",setPublicUrl:"set-public-url",configureTunnel:"configure-tunnel",restartTunnel:"restart-tunnel",disconnectTunnel:"disconnect-tunnel"});
}

