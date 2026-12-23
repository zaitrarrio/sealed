from playwright.sync_api import sync_playwright
with sync_playwright() as p:
 b=p.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
 t=b.new_page(viewport={'width':1360,'height':930})
 t.on('pageerror',lambda e:print(e))
 t.set_content(open('../Sealed-v2.html').read())
 for i in range(3):
  t.locator('#choices button').nth(i).click()
  for m in ['wide','phone']:
   t.click('#'+m)
   t.wait_for_timeout(250)
   t.screenshot(path=str(i)+m+'.png')
