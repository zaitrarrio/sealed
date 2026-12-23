from playwright.sync_api import sync_playwright
with sync_playwright() as p:
 b=p.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
 t=b.new_page(viewport={'width':1360,'height':930})
 t.set_content(open('../Sealed-v2.html').read())
 f=t.frames[-1]
 for m in ['wide','phone']:
  t.click('#'+m)
  for i in range(6):
   f.locator(f'[data-a="work:{i}"]').click()
   t.wait_for_timeout(100)
   t.locator('iframe').screenshot(path=f'{m}-{i}.png')
