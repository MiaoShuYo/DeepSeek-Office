import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const browser = process.env.CHROME_BIN
assert(browser, 'Set CHROME_BIN to a Chromium-family browser executable')
const read = name => readFileSync(new URL('../src/client/' + name + '.js', import.meta.url), 'utf8')
const css = ['styles', 'sidebar'].flatMap(name => read(name).split('\n').filter(line => line.startsWith('[class*="_footArea"]') || line.startsWith('html:not([data-windows-titlebar]) [class*="_footArea"]'))).join('\n')
const dir = mkdtempSync(join(tmpdir(), 'office-footer-'))
const page = join(dir, 'footer.html')
const update = '<button class="update">Install and restart</button>'
const connect = '<span class="bt-connect-wrap"><button>Connect plugins</button></span>'
const settings = '<div class="_settingsArea_hash"><button class="account">Account</button></div>'
const item = child => '<div data-slot-item style="display:contents">' + child + '</div>'
const footer = (id, children, seat) => '<div id="' + id + '" class="_footArea_hash"><div class="_footerActions_hash"><div data-slot="sidebar.footer.action" style="display:contents">' + children + '</div></div>' + seat + '</div>'
writeFileSync(page, '<style>' + css + '</style>' +
  footer('legacy', connect + update, settings) +
  footer('wrapped', item(connect) + item(update), settings) +
  footer('fallback', item('<span class="bt-foot-account"><button class="account">Account</button></span>') + item(connect) + item(update), '') +
  '<script>document.body.dataset.pass=["legacy","wrapped","fallback"].every(id=>{const e=document.getElementById(id),a=e.querySelector(".account").getBoundingClientRect(),c=e.querySelector(".bt-connect-wrap").getBoundingClientRect(),u=e.querySelector(".update").getBoundingClientRect();return Math.abs((a.top+a.bottom)-(c.top+c.bottom))<2 && a.right<=c.left && u.bottom<=Math.min(a.top,c.top)})</script>')
const result = spawnSync(browser, ['--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + join(dir, 'profile'), '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 30000 })
assert.equal(result.status, 0, result.error?.message ?? result.stderr)
assert.match(result.stdout, /data-pass="true"/)
console.log('Footer layout verified for legacy, wrapped, and fallback account slots.')
