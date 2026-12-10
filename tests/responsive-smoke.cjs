const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const root = process.cwd();
const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp" };
const server = http.createServer((req,res)=>{
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url,"http://localhost").pathname); } catch { res.writeHead(400).end(); return; }
  const target = path.resolve(root, "." + pathname);
  const file = pathname === "/" ? path.join(root,"index.html") : target;
  if (!file.startsWith(root + path.sep)) { res.writeHead(403).end(); return; }
  fs.readFile(file,(err,data)=>{
    if(err){res.writeHead(404).end("Not found");return;}
    res.writeHead(200,{"Content-Type":mime[path.extname(file)]||"application/octet-stream","Cache-Control":"no-store"}).end(data);
  });
});

(async()=>{
  await new Promise(resolve=>server.listen(4173,"127.0.0.1",resolve));
  const browser=await chromium.launch({headless:true});
  const failures=[];
  try {
    for (const width of [320,360,375,390,414,430,768,1024,1366]) {
      const context=await browser.newContext({viewport:{width,height:900},isMobile:false,hasTouch:width<=430,deviceScaleFactor:1,serviceWorkers:"block"});
      const page=await context.newPage();
      page.on("pageerror",error=>{ if (!/\[Cloudflare Turnstile\].*110200/i.test(error.message)) failures.push(width+"px JavaScript: "+error.message); });
      await page.goto("http://127.0.0.1:4173/",{waitUntil:"domcontentloaded",timeout:15000});
      await page.waitForTimeout(2200);
      const result=await page.evaluate(()=>{
        const rect=e=>{const r=e.getBoundingClientRect();return {left:r.left,right:r.right,width:r.width,height:r.height};};
        const nav=document.querySelector("body>nav,nav[aria-label]");
        const main=document.querySelector("main");
        const svgs=[...document.querySelectorAll("nav svg")];
        const invisible=svgs.filter(e=>{const s=getComputedStyle(e),r=e.getBoundingClientRect();return s.display==="none"||s.visibility==="hidden"||Number(s.opacity)===0||r.width<1||r.height<1;}).length;
        return {
          viewport:innerWidth,documentWidth:document.documentElement.scrollWidth,
          main:main?rect(main):null,nav:nav?rect(nav):null,
          navIcons:svgs.length,invisibleNavIcons:invisible,
          ready:document.documentElement.dataset.s1BrandReady||null,
          visibleSections:[...document.querySelectorAll("main>section")].filter(s=>getComputedStyle(s).display!=="none").length
        };
      });
      if(result.documentWidth>width+2)failures.push(width+"px horizontal overflow: document "+result.documentWidth+"px");
      if(!result.main||result.main.left < -1||result.main.right > width+1)failures.push(width+"px main outside viewport: "+JSON.stringify(result.main));
      if(!result.nav||result.nav.left < -1||result.nav.right > width+1||result.nav.width<Math.min(width*.7,600))failures.push(width+"px navigation outside/too narrow: "+JSON.stringify(result.nav));
      if(result.navIcons<3||result.invisibleNavIcons>0)failures.push(width+"px navigation SVG icons missing: "+JSON.stringify(result));
      if(result.ready!=="1")failures.push(width+"px branding did not reach ready state");
      if(result.visibleSections===0)failures.push(width+"px no visible main section");
      console.log(JSON.stringify(result));
      await context.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  if(failures.length){console.error("\nRESPONSIVE CHECK FAILED\n"+failures.join("\n"));process.exit(1);}
  console.log("Responsive layout checks passed at 9 viewport widths.");
})().catch(error=>{console.error(error);process.exit(1);});
