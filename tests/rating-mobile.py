"""Run from project root with Python Playwright, after node tools/build.mjs."""
import http.server
import os
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), http.server.SimpleHTTPRequestHandler)
threading.Thread(target=server.serve_forever, daemon=True).start()
site = 'http://127.0.0.1:%s/' % server.server_port
out = Path(os.getenv('SCREENSHOTS', '/tmp/pitlane-preview'))
out.mkdir(exist_ok=True)
calls, errors, delayed = [], [], []
mode = 'error'
samples = [dict(t=11.78 + i * .24, car=car, name='Тест %02d' % (i+1), gps=True, gpsQ='AB'[i%2],
                verified=True, chip=1, valid=True, src='ext', pilotId='p_00000000-0000-4000-8000-%012d' % i,
                prep='stock', tyreT='street', wx={'tod':'day'})
           for i, car in enumerate(['BMW M3','Audi RS 5','Toyota Supra','BMW M2','Porsche 911','Audi S3'])]
headers = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'}

def route(r):
    url = r.request.url
    if url.startswith(site):
        return r.continue_()
    if r.request.method == 'OPTIONS':
        return r.fulfill(status=204, headers=headers)
    if '/tops/' in url:
        calls.append(url.split('/tops/')[1])
        if mode == 'delay':
            delayed.append(r)
            return
        if mode == 'rows':
            return r.fulfill(json={'status':'active','rows':samples + [dict(samples[0], chip=0, t=1), dict(samples[1], gpsQ='C', t=1)]}, headers=headers)
        if mode == 'paused':
            return r.fulfill(json={'status':'verification_unavailable','rows':[]}, headers=headers)
        if mode == 'empty':
            return r.fulfill(json={'status':'active','rows':[]}, headers=headers)
    if '/auth/config' in url:
        return r.fulfill(json={'telegram':True,'sms':False,'telegramBotId':123456}, headers=headers)
    r.fulfill(status=503, json={}, headers=headers)

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.getenv('CHROME'))
    page = browser.new_page(viewport={'width':390,'height':844}, service_workers='block', reduced_motion='reduce')
    page.set_default_timeout(4000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.route('**/*', route)
    def shot(name):
        page.wait_for_timeout(450)
        page.screenshot(path=out / (name+'.png'))
        print(name, calls, errors, flush=True)
    loc = page.locator
    page.add_init_script("""if (!localStorage.getItem('pitlane-v1')) localStorage.setItem('pitlane-v1', JSON.stringify({
      trackId:'sochi', laps:{sochi:[{ms:122345, at:1700000000000, how:'gate'}]}
    }))""")
    page.goto(site)
    page.get_by_text('Пропустить',exact=True).first.click(timeout=10000)
    loc('[data-n3=tops]').click()
    loc('#topsBoard button').wait_for()
    shot('error')
    assert calls == ['drag/0-100?board=2']
    assert 'Повторить' in loc('#topsBoard').inner_text()
    mode = 'paused'
    loc('#topsBoard button').click()
    page.get_by_text('Публичный зачёт приостановлен').wait_for()
    shot('paused')
    loc('#topsBoard button').click()
    loc('#view-history.active').wait_for()
    assert page.evaluate("JSON.parse(localStorage.getItem('pitlane-v1')).laps.sochi[0].ms") == 122345
    assert '2:02.34Личный' in loc('#thList').text_content(), loc('#thList').text_content()
    loc('[data-n3=tops]').click()
    mode = 'empty'
    loc('#boardEvent').select_option('0-60')
    page.get_by_text('Нет подтверждённых результатов').wait_for()
    shot('empty')
    mode = 'delay'
    loc('#boardEvent').select_option('100-200')
    page.wait_for_timeout(150)
    shot('loading')
    mode = 'rows'
    loc('#boardEvent').select_option('402m')
    loc('.t72-row').first.wait_for()
    for r in delayed:
        r.fulfill(json=[],headers=headers)
    page.evaluate("""document.querySelector('.tops-head h1, .tops-head h2').textContent='Топы · ТЕСТ'""")
    shot('synthetic')
    assert loc('#topsBoard .t72-row').count() == 6
    for width in [320,375,390,430,1280]:
        page.set_viewport_size({'width':width,'height':720})
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
        assert loc('#boardEvent').bounding_box()['height'] >= 44
    page.set_viewport_size({'width':390,'height':844})
    loc('#boardGrade').select_option('A')
    assert loc('#topsBoard .t72-row').count() == 3
    loc('#btnTopsMore').click()
    shot('filters')
    page.evaluate("""for (const id of ["topMyCityOnly","topMyCarOnly","topValidOnly"]) document.getElementById(id).checked = id !== "topValidOnly" """)
    assert not loc('#topWeatherChips').is_visible()
    loc('#topModelFilter').select_option('BMW M3')
    loc('[data-prep=stock]').click()
    loc('[data-tod=day]').click()
    loc('#topsShow').click()
    loc('#boardPeriod').select_option('today')
    loc('[data-board=lap]').click()
    loc('#trackSearch').fill('Сочи')
    loc('#btnTopsMore').click()
    loc('[data-wx=wet]').click()
    loc('#topsReset').click()
    assert loc('#topsActive').inner_text() == ''
    assert loc('#topValidOnly').is_checked()
    assert not loc("#topMyCityOnly").is_checked() and not loc("#topMyCarOnly").is_checked()
    assert loc('#topModelFilter').input_value() == ''
    loc('#topsShow').click()
    loc('[data-board=drag]').click()
    assert loc('#boardEvent').input_value() == '402m'
    assert calls.count('drag/402m?board=2') == 1
    loc('[data-n3=zamer]').click()
    loc('#z61Chip').click()
    loc('#gps61').wait_for()
    shot('connection')
    loc('#gps61Close').click()
    loc('#btnProfile').click()
    shot('guest')
    assert loc('#btnTgLogin').is_visible() and loc('[data-pf6=mycar]').is_visible()
    assert not loc('#pf6Pass').is_visible()
    loc('#n3Fab').click()
    shot('more')
    loc('#n3Fab').click()
    loc('[data-n3=shop]').click()
    shot('store')
    assert not errors, errors
    browser.close()
