const assert = require("node:assert/strict");

module.exports = async function verifyRecommendations(page) {
  const panel=page.getByRole("region",{name:"推荐先做"});
  const heading=page.locator(".todo-view-header");
  const toggle=heading.getByRole("button",{name:"AI 推荐",exact:true});
  const refresh=heading.getByRole("button",{name:"刷新推荐",exact:true});
  const toolbar=page.getByRole("group",{name:"按分栏筛选"});
  const rows=page.locator("[data-todo-row-id]");
  const modelCalls=[];
  const track=request=>{if(request.url().endsWith("/api/todo-recommendations")) modelCalls.push(request.url());};
  page.on("request",track);
  const add=async title=>{
    await page.getByRole("textbox",{name:"添加今日待办"}).fill(title);
    await page.getByRole("button",{name:"整理并加入"}).click();
    await rows.filter({has:page.getByText(title,{exact:true})}).waitFor();
  };
  try {
    const paper="查清测试会议怎么投稿", broad="有空再学习 AI", urgent="提交测试实验报告，今天截止";
    await add(paper);
    await add(broad);
    const jump=panel.getByRole("button",{name:"定位待办："+paper,exact:true});
    await jump.click();
    const original=rows.filter({has:page.getByText(paper,{exact:true})});
    assert(await original.evaluate(n=>document.activeElement===n));
    assert.equal(await panel.getByText(broad,{exact:true}).count(),0);
    const backToTop=page.getByRole("button",{name:"回到顶部",exact:true});
    await page.locator(".view-scroll").evaluate(pane=>pane.scrollTo({top:pane.scrollHeight,behavior:"instant"}));
    await backToTop.click();
    await page.waitForFunction(()=>document.querySelector(".view-scroll")?.scrollTop===0);
    assert(await heading.locator("h1").evaluate(title=>document.activeElement===title));
    await backToTop.waitFor({state:"hidden"});
    await add(urgent);
    await panel.getByRole("button",{name:"定位待办："+urgent,exact:true}).waitFor();
    assert.equal(await panel.locator("li strong").first().innerText(),urgent);
    assert((await panel.locator("li p").first().innerText()).length > 8);
    const count=await heading.locator(".todo-total").innerText();
    assert.equal(await toggle.getAttribute("aria-pressed"),"true");
    await toggle.click();
    await panel.waitFor({state:"hidden"});
    assert.equal(await heading.locator(".todo-total").innerText(),count);
    await page.reload();
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"),"false");
    assert.equal(await panel.count(),0);
    await refresh.click();
    await refresh.getByText("已刷新").waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"),"true");
    assert.equal(await panel.locator("li strong").first().innerText(),urgent);
    if (process.env.MAINLINE_NATIVE_SCREENSHOT) {
      await panel.scrollIntoViewIfNeeded();
      try { await page.screenshot({ path: process.env.MAINLINE_NATIVE_SCREENSHOT, timeout: 4500 }); }
      catch { console.log("Native compositor capture unavailable on this isolated desktop"); }
    }
    await page.getByRole("button",{name:"完成："+urgent,exact:true}).click();
    await panel.getByRole("button",{name:"定位待办："+urgent,exact:true}).waitFor({state:"detached"});
    await jump.waitFor();
    await toolbar.getByRole("button",{name:/^科研进度/}).click();
    assert.equal(await page.getByRole("button",{name:"定位待办："+paper,exact:true}).count(),0);
    await toolbar.getByRole("button",{name:/^全部/}).click();
    await jump.waitFor();
    const ordinary="把测试日志备份到移动硬盘";
    await add(ordinary);
    await refresh.click();
    await refresh.getByText("已刷新").waitFor();
    await panel.getByRole("button",{name:"定位待办："+ordinary,exact:true}).waitFor();
    assert.deepEqual(modelCalls,[]);
  } finally { page.off("request",track); }
};
