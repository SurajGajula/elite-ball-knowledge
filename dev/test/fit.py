# Every screen must fit the viewport: the page itself never scrolls. Screenshots each screen on a small phone.
import sys
from playwright.sync_api import sync_playwright
BASE = sys.argv[1] if len(sys.argv) > 1 else "http://localhost:8787"
W, H = 375, 600   # iPhone SE minus browser bars
bad = []
def check(pg, name):
    pg.wait_for_timeout(400)
    over = pg.evaluate("Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - innerHeight")
    clipped = pg.evaluate("""[...document.querySelectorAll('.foot button, .foot p')].filter(e=>e.offsetParent && e.getBoundingClientRect().bottom > innerHeight+1).length + [...document.querySelectorAll('.scr')].filter(e=>e.offsetParent && e.scrollHeight > e.clientHeight+1).length""")
    pg.screenshot(path=f"/tmp/fit-{name}.png")
    print(f"{name:10} overflow={over} clipped_footer={clipped}")
    if over > 0 or clipped: bad.append(name)
with sync_playwright() as p:
    b = p.chromium.launch()
    h = b.new_context(viewport={"width": W, "height": H}).new_page()
    g = b.new_context(viewport={"width": W, "height": H}).new_page()
    h.goto(BASE + "/#play"); h.wait_for_selector("#nick"); check(h, "home")
    h.fill("#nick", "Hana"); h.wait_for_timeout(600); h.click("[data-act=create]"); h.wait_for_selector(".code .tile")
    code = "".join(h.locator(".code .tile").all_inner_texts())
    g.goto(BASE + "/#play"); g.wait_for_selector("#nick"); g.fill("#nick", "Gus"); g.fill("#code", code); g.click("[data-act=join]"); g.wait_for_selector("text=Waiting for the host")
    check(h, "lobby"); check(g, "lobby-g")
    h.click("[data-rounds='3']"); h.click("[data-act=start]"); h.wait_for_selector("#ans"); g.wait_for_selector("#ans")
    P = h.evaluate("fetch('/data/q/'+window.__ebk.S.g.q+'.json').then(r=>r.json())")
    for a in P["answers"][:30]:
        h.fill("#ans", a["name"]); h.press("#ans", "Enter"); h.wait_for_timeout(40)
    h.fill("#ans", "zzzzqq"); h.press("#ans", "Enter")
    for a in P["answers"][:3]:
        g.fill("#ans", a["name"]); g.press("#ans", "Enter"); g.wait_for_timeout(40)
    check(h, "answer")
    h.click("#doneB"); g.click("#doneB"); h.wait_for_selector(".tabs"); h.wait_for_timeout(3500); check(h, "reveal")
    for t in ["picks", "miss", "nc"]:
        h.click(f"[data-tab={t}]"); check(h, "rev-" + t)
    h.click("[data-act=next]"); h.wait_for_selector("#ans"); h.click("#doneB"); g.click("#doneB")
    h.wait_for_selector("[data-act=next]"); h.click("[data-act=next]"); h.wait_for_selector("#ans"); h.click("#doneB"); g.click("#doneB")
    h.wait_for_selector("text=Final scores"); h.click("text=Final scores"); h.wait_for_selector("[data-act=again]"); check(h, "final")
    d = b.new_context(viewport={"width": W, "height": H}).new_page()
    d.goto(BASE + "/#play"); d.wait_for_selector("button.daily"); d.wait_for_timeout(500); d.click("button.daily"); d.wait_for_selector("#ans")
    d.click("#doneB"); d.wait_for_selector("[data-act=sharedaily]"); check(d, "daily")
    d.goto(BASE + "/#make"); d.wait_for_selector("#mkName")
    for i in range(3): d.click("#mkAdd")
    check(d, "make")
    d.click("#helpB"); check(d, "help")
    b.close()
print("FAILED:", bad) if bad else print("all screens fit")
