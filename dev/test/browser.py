# Browser test: two players, a party game, plus solo, daily and a custom pack. Needs the dev server running.
import sys, re, json
from playwright.sync_api import sync_playwright
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787"
errs = []
def watch(pg, name):
    pg.on("console", lambda m: m.type == "error" and errs.append(f"{name}: {m.text}"))
    pg.on("pageerror", lambda e: errs.append(f"{name}: {e}"))
with sync_playwright() as p:
    b = p.chromium.launch()
    h = b.new_context(viewport={"width": 400, "height": 860}).new_page(); watch(h, "host")
    g = b.new_context(viewport={"width": 400, "height": 860}).new_page(); watch(g, "guest")
    h.goto(BASE + "/#play"); h.wait_for_selector("#nick")
    h.fill("#nick", "Hana"); h.wait_for_timeout(800); h.click("[data-act=create]")
    h.wait_for_selector(".code .tile"); code = "".join(h.locator(".code .tile").all_inner_texts())
    print("room", code)
    g.goto(BASE + "/#play"); g.wait_for_selector("#nick"); g.fill("#nick", "Gus"); g.fill("#code", code); g.click("[data-act=join]")
    g.wait_for_selector("text=Waiting for the host")
    h.wait_for_function("document.querySelectorAll('[data-dyn=players] .av').length===2")
    h.click("[data-rounds='3']"); h.click("[data-time='20']")
    h.locator("[data-topic='Food']").click()
    h.wait_for_timeout(300)
    h.screenshot(path="/tmp/s-lobby.png")
    h.click("[data-act=start]")
    h.wait_for_selector("#ans"); g.wait_for_selector("#ans")
    q = h.inner_text(".prompt h2"); print("q1:", q)
    P = h.evaluate("fetch('/data/q/'+window.__ebk.S.g.q+'.json').then(r=>r.json())")
    names = [a["name"] for a in P["answers"]]
    for n in names[:3] + [names[-1], "zzzzqq"]:
        h.fill("#ans", n); h.press("#ans", "Enter"); h.wait_for_timeout(150)
    # a close misspelling just counts
    nm = names[1]
    if len(nm) >= 6:
        h.fill("#ans", nm[:-1] + "qx"); h.press("#ans", "Enter"); h.wait_for_timeout(100); print("typo fb:", h.inner_text("#fb"))
    for n in names[:2] + [names[len(names)//2]]:
        g.fill("#ans", n); g.press("#ans", "Enter"); g.wait_for_timeout(150)
    h.screenshot(path="/tmp/s-answer.png")
    h.click("#doneB"); g.click("#doneB")
    h.wait_for_selector(".tabs", timeout=8000); g.wait_for_selector(".tabs")
    h.wait_for_timeout(3500); h.screenshot(path="/tmp/s-reveal.png", full_page=True)
    assert h.locator("[data-tab=miss]").count() == 0; print("no missed tab")
    h.click("[data-tab=nc]"); h.locator("[data-report]").first.click(); h.wait_for_selector("text=Sent"); print("report sent")
    print("misses listed:", h.evaluate("fetch('/api/misses?min=3').then(r=>r.json()).then(x=>x.map(m=>m.text+':'+m.reports).join(','))"))
    # guest reloads mid-game and rejoins
    h.click("[data-act=next]"); g.wait_for_selector("#ans")
    g.fill("#ans", "something"); g.press("#ans", "Enter")
    g.reload(); g.wait_for_selector("[data-act=rejoin]"); g.click("[data-act=rejoin]"); g.wait_for_selector("#ans")
    print("guest rejoined into round", g.evaluate("window.__ebk.S.g.r"))
    # host leaves the page: guest should become host after the grace period
    h.close()
    g.wait_for_function("window.__ebk.S.players.find(p=>p.id===window.__ebk.C.cid).host", timeout=40000)
    print("guest is host now")
    g.wait_for_selector("[data-act=next]", timeout=30000)
    g.click("[data-act=next]"); g.wait_for_selector("#ans"); g.click("#doneB")
    g.wait_for_selector("[data-act=next]"); g.click("[data-act=next]")
    g.wait_for_selector("[data-act=again]"); g.screenshot(path="/tmp/s-final.png", full_page=True)
    # daily
    d = b.new_context(viewport={"width": 400, "height": 860}).new_page(); watch(d, "daily")
    d.goto(BASE + "/#play"); d.wait_for_selector("button.daily"); d.wait_for_timeout(600); d.click("button.daily"); d.wait_for_selector("#ans")
    DP = d.evaluate("fetch('/data/q/'+window.__ebk.S.g.q+'.json').then(r=>r.json())")
    for a in DP["answers"][:2] + DP["answers"][-2:]:
        d.fill("#ans", a["name"]); d.press("#ans", "Enter"); d.wait_for_timeout(100)
    d.click("#doneB"); d.wait_for_selector("[data-act=sharedaily]"); d.wait_for_timeout(500)
    d.screenshot(path="/tmp/s-daily.png", full_page=True)
    d.click("[data-act=leave]"); d.wait_for_selector("button.daily"); print("daily button:", d.inner_text("button.daily").replace("\n", " "))
    # make a pack and play it solo
    d.goto(BASE + "/#make"); d.wait_for_selector("#mkName")
    d.fill("#mkName", "Bio 101"); d.fill(".mqText", "Name an organelle"); d.fill(".mqAns", "nucleus\nmitochondria | mitochondrion\nribosome\ngolgi apparatus | golgi\nlysosome\nvacuole\nchloroplast")
    d.click("#makeF button:not([type=button])"); d.wait_for_selector("#mkDone .code"); d.screenshot(path="/tmp/s-pack.png")
    d.click("text=Play it"); d.wait_for_selector("[data-act=solopack]"); d.click("[data-act=solopack]")
    d.wait_for_selector("[data-act=start]"); d.click("[data-act=start]"); d.wait_for_selector("#ans")
    for n in ["golgi", "chloroplast", "nucleus"]:
        d.fill("#ans", n); d.press("#ans", "Enter"); d.wait_for_timeout(100)
    d.click("#doneB"); d.wait_for_selector(".tabs"); d.wait_for_timeout(400)
    d.screenshot(path="/tmp/s-solo-reveal.png", full_page=True)
    print("solo pack reveal ok")
    b.close()
print("console errors:", errs or "none")
