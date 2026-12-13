const assert = require("node:assert/strict");

module.exports = async function verifyColumns(page) {
  const toolbar = page.getByRole("group", {name:"按分栏筛选"});
  const filter = name => toolbar.getByRole("button", {name:new RegExp("^"+name+"\\s*\\d")});
  const panel = name => page.getByRole("region", {name,exact:true});
  const order = page.getByRole("combobox",{name:"全部待办排列方式"});
  const visibleRows = page.locator("[data-todo-row-id]");
  const rowOrder = () => visibleRows.evaluateAll(nodes=>nodes.map(n=>n.dataset.todoRowId));
  const dragBelow = async (from,to) => {
    await to.scrollIntoViewIfNeeded();
    const handle=await from.locator(".today-todo-drag-handle").boundingBox();
    const target=await to.boundingBox();
    await page.mouse.move(handle.x+4,handle.y+4);
    await page.mouse.down();
    await page.mouse.move(handle.x+4,target.y+target.height-2,{steps:10});
    const reordered=page.waitForResponse(r=>r.url().endsWith("/api/action") && r.request().postData()?.includes("todayTodo.reorder"));
    await page.mouse.up();
    assert.equal((await reordered).status(),200);
  };
  const create = async (name,color) => {
    await page.getByRole("button",{name:"新建分栏",exact:false}).click();
    await page.getByRole("textbox",{name:"分栏名称"}).fill(name);
    await page.getByRole("button",{name:color,exact:true}).click();
    await page.getByRole("button",{name:"保存分栏"}).click();
    await panel(name).waitFor();
  };
  const add = async (title, shortcut=false) => {
    const input=page.getByRole("textbox",{name:"添加今日待办"});
    await input.fill(title);
    if (shortcut) await input.press("Control+Enter");
    else await page.getByRole("button",{name:"整理并加入"}).click();
    await page.locator("[data-todo-row-id]").filter({hasText:title}).first().waitFor();
  };
  await add("整理今天的会议纪要");
  await create("科研","松绿");
  await add("核对实验记录",true);
  await add("整理阶段结果");
  await create("申请","琥珀");
  await add("检查申请材料");
  assert.equal(await page.getByText("核对实验记录",{exact:true}).count(),0);
  await filter("全部").click();
  assert.equal(await order.inputValue(),"original");
  assert.equal(await page.locator(".todo-column-panel").count(),0);
  const originalOrder=await rowOrder();
  await dragBelow(visibleRows.nth(0),visibleRows.nth(1));
  await page.waitForFunction(first=>document.querySelector("[data-todo-row-id]")?.dataset.todoRowId!==first,originalOrder[0]);
  const manualOrder=await rowOrder();
  const todo="整理今天的会议纪要";
  const row=visibleRows.filter({has:page.getByText(todo,{exact:true})});
  const badge=row.locator(".column-picker-face");
  assert.equal(await badge.innerText(),"");
  assert.equal(await toolbar.getByRole("button",{name:/未分栏/}).count(),0);
  const select=page.getByRole("combobox",{name:"移动分栏："+todo});
  const moved=page.waitForResponse(r=>r.url().endsWith("/api/action") && r.request().postData()?.includes("todayTodo.assignColumn"));
  await select.selectOption({label:"科研"});
  assert.equal((await moved).status(),200);
  await row.locator(".column-picker-face").getByText("科研",{exact:true}).waitFor();
  await order.selectOption("column");
  assert.equal(await page.locator(".todo-column-panel").count(),0);
  assert.equal(await panel("未分栏").count(),0);
  const badgeTexts=()=>visibleRows.locator(".column-picker-face").allTextContents();
  assert.deepEqual(await badgeTexts(),["科研","科研","科研","申请"]);
  await row.hover();
  await select.selectOption({label:"移出分栏"});
  await page.waitForFunction(title=>Array.from(document.querySelectorAll("[data-todo-row-id]")).at(-1)?.querySelector("strong")?.textContent===title,todo);
  assert.deepEqual(await badgeTexts(),["科研","科研","申请",""]);
  assert(!((await page.locator("main.today-todo-view").innerText()).includes("未分栏")));
  await page.reload();
  await row.waitFor();
  assert.equal(await order.inputValue(),"column");
  assert.deepEqual(await badgeTexts(),["科研","科研","申请",""]);
  const namedChips=toolbar.locator("[data-sort-column]");
  const namedOrder=()=>namedChips.evaluateAll(buttons=>buttons.map(b=>b.dataset.sortColumn));
  const initialChips=await namedOrder();
  await page.evaluate(ids=>localStorage.setItem("mainline-notebook.todo-column-order",JSON.stringify(ids)),initialChips);
  await page.reload();
  await page.waitForFunction(async ids=>{
    const state=await (await fetch("/api/state")).json(), saved=state.meta.pendingTodoColumnOrder;
    return !localStorage.getItem("mainline-notebook.todo-column-order") && saved?.seedOnly &&
      JSON.stringify(saved.columns.map(c=>c.id))===JSON.stringify(ids);
  },initialChips);
  const moveChip = async (source, destination) => {
    await source.scrollIntoViewIfNeeded();
    const origin=await source.boundingBox(), target=await destination.boundingBox();
    await page.mouse.move(origin.x+origin.width/2,origin.y+origin.height/2);
    await page.mouse.down();
    await source.locator("xpath=self::*[@data-held]").waitFor();
    await page.mouse.move(target.x+target.width/2,target.y+target.height/2,{steps:6});
    const saved=page.waitForResponse(r=>r.url().endsWith("/api/action") && r.request().postData()?.includes("todayTodo.reorderColumns"));
    await page.mouse.up();
    assert.equal((await saved).status(),200);
  };
  await moveChip(filter("申请"),filter("科研"));
  assert.equal(await filter("全部").getAttribute("aria-pressed"),"true");
  assert.deepEqual(await namedOrder(),[...initialChips].reverse());
  const durable = await page.evaluate(async () => ({ order:(await (await fetch('/api/state')).json()).meta.pendingTodoColumnOrder,
    legacy: localStorage.getItem("mainline-notebook.todo-column-order") }));
  assert.deepEqual(durable.order.columns.map(c=>c.id),[...initialChips].reverse());
  assert.equal(durable.legacy,null);
  assert.deepEqual(await badgeTexts(),["申请","科研","科研",""]);
  await page.reload();
  await row.waitFor();
  assert.deepEqual(await namedOrder(),[...initialChips].reverse());
  await moveChip(filter("申请"),filter("科研"));
  assert.deepEqual(await namedOrder(),initialChips);
  await order.selectOption("original");
  assert.deepEqual(await rowOrder(),manualOrder);
  if (process.env.MAINLINE_COLUMN_SCREENSHOT) {
    // Hidden WebView2 hosts can render normally while declining compositor captures.
    // Render this isolated account's live page in headless Edge for the preview.
    const path = require("node:path");
    const {chromium}=require("playwright");
    const browser=await chromium.launch({channel:"msedge"});
    try {
      const preview=await browser.newPage({viewport:{width:1500,height:960}});
      await preview.goto(page.url());
      await preview.locator("[data-todo-row-id]").filter({hasText:"核对实验记录"}).waitFor();
      const inputBox=await preview.getByRole("textbox",{name:"添加今日待办"}).boundingBox();
      const actionsBox=await preview.locator(".todo-capture-actions").boundingBox();
      assert(inputBox.x+inputBox.width<=actionsBox.x, "Desktop capture actions stay to the right of the textarea");
      await preview.screenshot({path:process.env.MAINLINE_COLUMN_SCREENSHOT});
      await preview.getByRole("combobox",{name:"全部待办排列方式"}).selectOption("column");
      await preview.waitForFunction(()=>document.querySelector("[data-todo-row-id] .column-picker-face")?.textContent==="科研");
      await preview.screenshot({path:process.env.MAINLINE_COLUMN_SCREENSHOT.replace(/\.png$/, "-按分栏.png")});
    } finally { await browser.close(); }
  }
  await filter("科研").click();
  const list=panel("科研");
  await list.getByRole("heading",{name:/科研/}).waitFor();
  const rows=list.locator("[data-todo-row-id]");
  const initial=await rows.evaluateAll(nodes=>nodes.map(n=>n.dataset.todoRowId));
  await dragBelow(rows.nth(0),rows.nth(1));
  await page.reload();
  await filter("科研").click();
  const ordered=await rows.evaluateAll(nodes=>nodes.map(n=>n.dataset.todoRowId));
  assert.notDeepEqual(ordered,initial);
  await list.getByRole("button",{name:"置顶：核对实验记录",exact:true}).click();
  await list.getByRole("button",{name:"取消置顶：核对实验记录",exact:true}).waitFor();
  await list.locator("article[data-todo-row-id]").filter({hasText:"核对实验记录"}).getByRole("button",{name:"明天",exact:true}).click();
  await page.locator(".todo-scheduled-item").getByText("核对实验记录",{exact:true}).waitFor();
  await page.getByRole("button",{name:"编辑分栏"}).click();
  await page.getByRole("textbox",{name:"分栏名称"}).fill("科研进度");
  await page.getByRole("button",{name:"紫色",exact:true}).click();
  await page.getByRole("button",{name:"保存分栏"}).click();
  await panel("科研进度").waitFor();
  assert.equal(await filter("科研进度").evaluate(n=>n.style.getPropertyValue("--column-color")),"#845ab6");
  await filter("申请").click();
  assert.equal(await page.locator(".todo-scheduled-item").count(),0);
  await filter("全部").click();
};
