/** The invented sites, served from this file. */
import http from 'node:http';
import { demoForm } from '../demo-form.mjs';
import { J } from './common.mjs';

export const SITE = 'pinekettle.example';
/** The other invented site, of the long form. */
export const MARKET = 'harborstreet.example';

// ---------------------------------------------------------------- the shop

export const COFFEES = [
  ['Morning Fog', 'Light roast', 13.5, '#d9a566'],
  ['Night Owl', 'Dark roast', 11, '#5b3a29'],
  ['Red Barn', 'Medium roast', 12.75, '#a4552f'],
  ['Deep Harbor', 'Dark roast', 14.25, '#3a2a25'],
];
const money = (value) => `$${value.toFixed(2)}`;
const bag = (color) =>
  `<svg viewBox="0 0 60 76" width="54" height="68" aria-hidden="true"><path d="M8 14h44l4 58a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z" fill="${color}"/><path d="M8 14l3-11h38l3 11z" fill="${color}" opacity=".72"/><rect x="15" y="32" width="30" height="24" rx="3" fill="#fbf6ec"/><path d="M30 37c5 3 5 11 0 14-5-3-5-11 0-14z" fill="${color}"/></svg>`;
/** The cart sits on the left: on the right, the notice that Levitate draws on the page would cover it. */
const page = (title, body, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,">
<style>*{box-sizing:border-box}body{margin:0;font:15px/1.45 "Segoe UI",system-ui,sans-serif;color:#2b2622;background:#fbf7f0}
header{display:flex;align-items:center;gap:10px;padding:14px 22px;background:#fff;border-bottom:1px solid #e9dfd0}
header b{font:600 19px Georgia,serif;letter-spacing:.01em;margin-right:10px}header a{color:#2b2622;text-decoration:none;font-weight:600;border:1px solid #d9cbb5;border-radius:999px;padding:6px 14px}
main{padding:20px 22px}h1{font:600 23px Georgia,serif;margin:0 0 14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.item{display:flex;gap:14px;background:#fff;border:1px solid #ece2d3;border-radius:12px;padding:14px}
.item h2{font-size:16px;margin:0}.item p{margin:1px 0 6px;color:#6f6459}.item strong{display:block;margin-bottom:8px;font-size:16px}
button{font:600 14px "Segoe UI",system-ui,sans-serif;color:#fff;background:#2f6b4f;border:0;border-radius:8px;padding:8px 14px}
.cart{background:#fff;border:1px solid #ece2d3;border-radius:12px;padding:6px 18px 18px;max-width:430px}.row{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid #f0e8db}
.total{font-weight:700;border:0;font-size:17px}.cart button{width:100%;padding:11px;margin-top:4px}</style></head><body>
<header><b>Pine &amp; Kettle</b><a href="/cart" id="cart">Cart (<span id="n">0</span>)</a></header><main>${body}</main>
<script>const n=()=>JSON.parse(localStorage.cart||'{}');const show=()=>{document.getElementById('n').textContent=Object.values(n()).reduce((a,b)=>a+b,0)};show();
function add(id){const c=n();c[id]=(c[id]||0)+1;localStorage.cart=JSON.stringify(c);show()}${script}</script></body></html>`;
export const FIELDS = ['Company name', 'Trade name', 'Contact person', 'Phone', 'Street', 'Number', 'City', 'Postal code', 'Country', 'Website'];
/** Twenty fields, for the clip of what Levitate draws on the page. */
export const SUPPLIER = [
  ['Company name', 'Fernhill Roasters'], ['Trade name', 'Fernhill'], ['Contact person', 'Ira Sol'], ['Role', 'Owner'], ['E-mail', 'ira@fernhill.example'],
  ['Phone', '555-0119'], ['Street', 'Orchard Road'], ['Number', '27'], ['Unit', 'Barn 2'], ['City', 'Millbrook'],
  ['Region', 'North Valley'], ['Postal code', '30518'], ['Country', 'Freedonia'], ['Website', 'fernhill.example'], ['Product line', 'Whole bean coffee'],
  ['Bags per month', '120'], ['Lead time', '5 days'], ['Payment terms', '30 days'], ['Delivery day', 'Tuesday'], ['Notes', 'Call before noon'],
];
const night = '<style>body{background:#17191d;color:#e8e6e1}header{background:#1f2227;border-color:#33363d}header a{color:inherit;border-color:#454952}</style>';
const supplierPage = (dark) =>
  page('New supplier · Pine & Kettle', `<h1>New supplier</h1><form class="four" onsubmit="return false">${SUPPLIER.map(([name], i) =>
    `<label>${name}<input id="s${i}" spellcheck="false"></label>`).join('')}</form><style>main{padding:16px 22px}.four{display:grid;grid-template-columns:repeat(4,1fr);gap:14px 12px}.four label{font-weight:600;font-size:13px}.four input{display:block;width:100%;margin-top:5px;padding:8px;font:14px "Segoe UI",system-ui,sans-serif;border:1px solid #c9bda9;border-radius:6px;background:transparent;color:inherit}</style>${dark ? night : ''}`);
/** A long form, to look at what Levitate draws over a light and a dark page. */
const formPage = (dark) =>
  page('New supplier · Pine & Kettle', `<h1>New supplier</h1><form class="grid" onsubmit="return false">${FIELDS.map((name, i) =>
    `<label style="font-weight:600">${name}<input id="f${i}" style="display:block;width:100%;margin-top:5px;padding:9px;font:inherit;border:1px solid #c9bda9;border-radius:6px;background:transparent;color:inherit"></label>`).join('')}<button id="save">Save supplier</button></form>${
    dark ? night : ''}`);
const PAGES = {
  '/': () =>
    page('Coffee · Pine & Kettle', `<h1>Whole bean coffee, 12 oz</h1><div class="grid">${COFFEES.map(([name, roast, price, color], i) =>
      `<article class="item">${bag(color)}<div><h2>${name}</h2><p>${roast}</p><strong>${money(price)}</strong><button onclick="add(${i})" aria-label="Add ${name} to cart">Add to cart</button></div></article>`).join('')}</div>`),
  '/apply': demoForm,
  '/form': () => formPage(false),
  '/form-dark': () => formPage(true),
  '/supplier': () => supplierPage(false),
  '/supplier-dark': () => supplierPage(true),
  '/cart': () =>
    page('Your cart · Pine & Kettle', '<h1>Your cart</h1><div class="cart" id="c"></div>',
      `const all=${J(COFFEES.map(([name, , price]) => [name, price]))};const m=(v)=>'$'+v.toFixed(2);let t=0;
       document.getElementById('c').innerHTML=Object.entries(n()).map(([i,q])=>{t+=q*all[i][1];return '<div class="row"><span>'+q+' × '+all[i][0]+'</span><span>'+m(q*all[i][1])+'</span></div>'}).join('')
       +'<div class="row"><span>Shipping</span><span>Free</span></div><div class="row total"><span>Total</span><span>'+m(t)+'</span></div><button id="order">Place order</button>';`),
};
export const shop = http.createServer((req, res) => {
  const found = PAGES[new URL(req.url || '/', 'http://x').pathname];
  res.writeHead(found ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(found ? found() : '');
});
await new Promise((r) => shop.listen(0, '127.0.0.1', r));
