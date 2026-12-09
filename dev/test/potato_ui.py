# Hot potato in two small-phone browsers: lobby, turns, boom, final. Screens must fit without page scroll.
import sys
from playwright.sync_api import sync_playwright
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787"
errs, bad = [], []
def fit(pg, name):
    pg.wait_for_timeout(300)
    over = pg.evaluate("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - innerHeight + [...document.querySelectorAll('.scr')].filter(e=>e.offsetParent && e.scrollHeight > e.clientHeight+1).length")
    pg.screenshot(path=f"/tmp/pot-{name}.png"); print(name, "overflow", over)
    if over > 0: bad.append(name)
with sync_playwright() as p:
    b = p.chromium.launch()
    pages = []
    for nm in ["Ann", "Ben", "Cy"]:
        pg = b.new_context(viewport={"width": 375, "height": 600}).new_page()
        pg.on("pageerror", lambda e: errs.append(str(e))); pg.on("console", lambda m: m.type == "error" and errs.append(m.text))
        pg.goto(BASE + "/#play"); pg.wait_for_selector("#nick"); pg.fill("#nick", nm); pages.append(pg)
    h = pages[0]; h.wait_for_timeout(500); h.click("[data-act=create]"); h.wait_for_selector(".code .tile")
    code = "".join(h.locator(".code .tile").all_inner_texts())
    for g in pages[1:]: g.fill("#code", code); g.click("[data-act=join]"); g.wait_for_selector("text=Waiting for the host")
    h.click("[data-game=potato]"); h.click("[data-tt='8']"); fit(h, "lobby")
    h.click("[data-act=start]"); h.wait_for_selector("#potF")
    P = h.evaluate("fetch('/data/q/'+window.__ebk.S.g.q+'.json').then(r=>r.json())")
    names = [a["name"] for a in sorted(P["answers"], key=lambda a: a.get("r", .5))]
    k = 0
    for _ in range(5):
        turn = h.evaluate("window.__ebk.S.g.pot.turn")
        pg = next(pg for pg in pages if pg.evaluate("window.__ebk.C.cid") == turn)
        pg.fill("#ans", names[k]); pg.press("#ans", "Enter"); k += 3; pg.wait_for_timeout(300)
    fit(h, "turns")
    h.wait_for_selector(".bomb", timeout=15000); fit(h, "boom")
    h.wait_for_selector("[data-act=again]", timeout=200000); fit(h, "final")
    b.close()
print("errors:", errs or "none"); print("FAILED fit:", bad) if bad else print("all fit")
