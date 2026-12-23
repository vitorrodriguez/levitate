/**
 * The long form of the main recording (`readme-images.mjs --only=hero`): six steps, one page, all invented.
 * The page notes the moment each field and each file arrives, and the moment it is on screen, so the numbers
 * of the recording come from it.
 */

const text = (name, value, extra = {}) => ({ name, value, ...extra });
const pick = (name, value, ...others) => ({ name, value, options: [...others, value].sort() });

export const STEPS = [
  ['Business', [
    text('Business name', 'Juniper Ceramics'), text('Trading name', 'Juniper'), pick('Business type', 'Partnership', 'Sole trader', 'Company'),
    text('Registration number', 'HSM-20417'), text('Year founded', '2019'), text('People on the team', '4'),
    text('Website', 'juniper.example'), text('Social profile', '@juniper'), pick('Main material', 'Clay', 'Wood', 'Textile', 'Glass'),
    text('Describe what you make', 'Hand-thrown mugs, bowls and planters, glazed in small batches.', { wide: true }),
  ]],
  ['Contact', [
    text('First name', 'Mara'), text('Last name', 'Ellwood'), text('Role', 'Co-owner'),
    text('E-mail', 'hi@juniper.example'), text('Phone', '555-0142'), pick('Best time to call', 'Morning', 'Afternoon', 'Evening'),
    text('Street', '18 Tidewater Lane'), text('Unit', 'B'), text('City', 'Harbor Falls'),
    pick('Region', 'North Shore', 'Old Town', 'Valley'), text('Postal code', '04512'),
  ]],
  ['Stall', [
    pick('Stall size', '3 x 3 m', '2 x 2 m', '6 x 3 m'), pick('Row', 'Waterfront', 'Main square', 'Garden'), pick('Power', 'One outlet', 'None', 'Two outlets'),
    text('Tables', '2'), text('Chairs', '3'), text('Shelves', '4'),
    text('Tent color', 'Off-white'), text('Arrival time', '06:45'), pick('Vehicle', 'Small van', 'Car', 'Truck'),
    text('Vehicle plate', 'HF 482'), text('Helpers for set-up', '2'),
  ]],
  ['Products', [1, 2, 3].flatMap((n) => [
    text(`Product ${n}`, ['Mug', 'Bowl', 'Planter'][n - 1]), pick(`Category ${n}`, ['Kitchen', 'Table', 'Garden'][n - 1], 'Decoration', 'Gifts'),
    text(`Price ${n}`, ['24.00', '58.00', '36.00'][n - 1]), text(`In stock ${n}`, ['60', '18', '25'][n - 1]),
  ])],
  ['Documents', [
    'Business license', 'Insurance certificate', 'Food-safe glaze report', 'Stall layout', 'Tent fire rating', 'Electrical check', 'Photo of the stall', 'Photo of the team', 'Logo',
    'Product photo 1', 'Product photo 2', 'Product photo 3', 'Price list', 'Reference letter 1', 'Reference letter 2', 'Vehicle permit', 'Tax form', 'Signed rules',
  ].map((name) => ({ name, file: true }))],
  ['Dates', [
    text('Insurer', 'Lighthouse Mutual'), text('Policy number', 'LM-77-3098'), text('Valid until', '12/31/2027'),
    text('Coverage', '500,000'), text('Emergency contact', 'Jonah Reyes'), text('Emergency phone', '555-0178'),
    pick('First weekend', 'May 8', 'May 1', 'May 15'), pick('Second weekend', 'June 12', 'June 5', 'June 19'), pick('Third weekend', 'July 10', 'July 3', 'July 17'),
    text('How did you hear about us', 'From a friend'), text('Anything else', 'Live wheel demo'),
  ]],
];

export const idOf = (step, i) => `s${step}f${i}`;
const all = STEPS.flatMap(([, fields]) => fields);
export const FIELD_COUNT = all.filter((f) => !f.file).length;
export const FILE_COUNT = all.filter((f) => f.file).length;

const control = (field, id) =>
  field.file
    ? `<label class="file" for="${id}"><span>${field.name}</span><em>Choose a file</em><input id="${id}" type="file" aria-label="${field.name}"></label>`
    : `<label${field.wide ? ' class="wide"' : ''}>${field.name}${
        field.options ? `<select id="${id}"><option value="">Select</option>${field.options.map((o) => `<option>${o}</option>`).join('')}</select>` : `<input id="${id}">`
      }</label>`;

export const demoForm = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Vendor application</title><link rel="icon" href="data:,">
<style>*{box-sizing:border-box}body{margin:0;font:14px/1.4 "Segoe UI",system-ui,sans-serif;color:#22303a;background:#f3f6f7}
header{padding:9px 24px 8px;background:#17414f;color:#fff}header b,header span{display:block}header b{font:600 18px Georgia,serif}header span{opacity:.8;font-size:12.5px}
ol{display:flex;gap:6px;list-style:none;margin:0;padding:13px 24px 0}ol li{flex:1;padding-bottom:7px;border-bottom:3px solid #cbd6da;color:#5c6d76;font-size:13px}ol li.on{border-color:#17414f;color:#17414f;font-weight:600}ol li.ok{border-color:#5d9c86}
main{padding:12px 24px 8px}h1{font:600 20px Georgia,serif;margin:0 0 12px}section{display:none}section.on{display:block}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:11px 14px}.four .grid{grid-template-columns:repeat(4,1fr)}label{font-weight:600;font-size:13px;color:#3b4c55}.wide{grid-column:1/-1}
input:not([type=file]),select{display:block;width:100%;height:36px;margin-top:4px;padding:0 10px;font:14px "Segoe UI",system-ui,sans-serif;color:#22303a;border:1px solid #b7c5cb;border-radius:6px;background:#fff}
.file{position:relative;display:block;border:1px dashed #a9bac1;border-radius:6px;padding:6px 10px;background:#fff}.file span,.file em{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.file em{font:12.5px "Segoe UI",system-ui,sans-serif;color:#5c6d76}
.file.has{border-style:solid;border-color:#5d9c86;background:#f0f8f5}.file.has em{color:#24664f}.file input{position:absolute;inset:0;opacity:0}
footer{display:flex;justify-content:flex-end;padding:4px 24px}button{font:600 14px "Segoe UI",system-ui,sans-serif;color:#fff;background:#17414f;border:0;border-radius:6px;padding:10px 20px}</style></head><body>
<header><b>Harbor Street Market</b><span>Vendor application</span></header>
<ol>${STEPS.map(([name], i) => `<li id="t${i}">${i + 1}. ${name}</li>`).join('')}</ol>
<main>${STEPS.map(([name, fields], i) => `<section id="p${i}"${name === 'Products' ? ' class="four"' : ''}><h1>${name}</h1><div class="grid">${fields.map((f, n) => control(f, idOf(i, n))).join('')}</div></section>`).join('')}</main>
<footer><button id="next" type="button">Next</button></footer>
<script>let at=0;const log=window.__log=[];const seen=new Set();
const show=()=>{document.querySelectorAll('section').forEach((s,i)=>s.classList.toggle('on',i===at));document.querySelectorAll('li').forEach((l,i)=>{l.classList.toggle('on',i===at);l.classList.toggle('ok',i<at)});
document.getElementById('next').textContent=at===${STEPS.length - 1}?'Pay the $45 fee and submit':'Next'};show();
document.getElementById('next').onclick=()=>{if(at<${STEPS.length - 1}){at++;show()}else document.title='Submitted'};
document.addEventListener('change',(e)=>{const t=e.target;if(!t.value||seen.has(t.id))return;seen.add(t.id);const file=t.type==='file';
if(file){const box=t.closest('.file');box.classList.add('has');box.querySelector('em').textContent=t.files[0].name}
const now=()=>performance.timeOrigin+performance.now(),entry=[now(),file?'file':'field'];log.push(entry);
requestAnimationFrame(()=>requestAnimationFrame(()=>entry.push(now())))},true)</script></body></html>`;
