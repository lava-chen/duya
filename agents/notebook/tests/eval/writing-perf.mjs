// Measure synchronous editor input latency on a synthetic long research notebook.
import { chromium } from "playwright";
import { createServer } from "vite";
const server = await createServer({ configFile: false, server: {host:"127.0.0.1",port:0}, logLevel:"error" }); await server.listen();
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.NOTEBOOK_CHROMIUM || undefined, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  const page = await browser.newPage({ viewport: { width: 1100, height: 730 } });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/agents/notebook/tests/eval/fixtures/writing-browser.html`);
  await page.getByRole("button",{name:"打开文件夹作为笔记库"}).waitFor();
  const length = await page.evaluate(() => {
    const content = Array.from({length:230},(_,i)=>
      `## 试验 ${i}\n\n模型结果使用的是 0.1° 网格和 station_id。保持后处理流程固定，再比较雨季和旱季的指标。本文把降水偏差、均方根误差和研究区的空间分布分别报告，在后续章节中复核。\n\n| 指标 | 值 |\n| ---- | --- |\n| RMSE | 7.1 |\n\n- 整理结果\n- 验证站点\n\n`
    ).join("");
    window.fixture.replaceFromOutside("Long.md", content); return content.length;
  });
  await page.getByRole("button",{name:"打开文件夹作为笔记库"}).click();
  await page.getByRole("button",{name:"Long",exact:true}).click();
  await page.locator(".cm-content").waitFor();
  const latency=await page.evaluate(async () => {
    const view=window.fixture.view();
    const times=[];
    const pos=view.state.doc.line(4).to;
    view.dispatch({selection:{anchor:pos}});
    for(let i=0;i<30;i++){
      await new Promise(resolve=>requestAnimationFrame(resolve));
      const point=view.state.selection.main.head;
      const start=performance.now();
      view.dispatch({ changes:{ from:point, insert:"测" }, selection:{anchor:point+1}, userEvent:"input.type" });
      times.push(performance.now()-start);
    }
    const sorted=times.slice(5).sort((a,b)=>a-b);
    return { count: sorted.length, p50: sorted[Math.floor(sorted.length*0.5)], p95: sorted[Math.floor(sorted.length*0.95)], max: sorted.at(-1) };
  });
  console.log(JSON.stringify({ docChars:length, ...latency }));
} finally {
  await browser?.close();
  await server.close();
}
