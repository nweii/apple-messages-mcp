// ABOUTME: Renders the shared, script-free document for the owner's Messages approval forms.
// Dynamic text is escaped by the views before it is placed in the page.
export function escapeHtml(s: string): string {
  return s.replaceAll(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

const dateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});

export function time(date: Date): string {
  return `<time datetime="${date.toISOString()}">${escapeHtml(dateFormat.format(date))}</time>`;
}

export function page(title: string, body: string, navigation = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafaf9">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#171818">
<title>${escapeHtml(title)} · Messages</title><style>
:root {
  color-scheme: light dark;
  --page: #fafaf9; --surface: #fff; --text: #202221; --muted: #585c59;
  --line: #d7d9d6; --control-edge: #828783; --action: #272a28; --on-action: #fff;
  --link: #26578a; --hover: #eeefed; --error: #a82f2c; --image-ring: rgb(0 0 0 / 10%);
  font: 100%/1.5 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
  -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale;
}
@media (prefers-color-scheme: dark) {
  :root {
    --page: #171818; --surface: #202221; --text: #f2f3f1; --muted: #b0b5b0;
    --line: #414440; --control-edge: #777d77; --action: #e3e6e1; --on-action: #1c201c;
    --link: #9cc7f6; --hover: #2c302d; --error: #ffaaa5; --image-ring: rgb(255 255 255 / 10%);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0 auto; max-width: 40rem; color: var(--text); background: var(--page);
  padding: max(1rem, env(safe-area-inset-top)) max(1.25rem, env(safe-area-inset-right))
    max(3rem, env(safe-area-inset-bottom)) max(1.25rem, env(safe-area-inset-left));
  overflow-wrap: anywhere;
}
header, .section-head { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; }
header { min-height: 3rem; border-block-end: 1px solid var(--line); }
header strong { font-size: 1rem; font-weight: 600; }
main { padding-block-start: clamp(1.6rem, 5vw, 3rem); }
h1, h2 { text-wrap: balance; margin: 0; line-height: 1.2; }
h1 { font-size: clamp(1.8rem, 5vw, 2.25rem); font-weight: 630; letter-spacing: -.035em; }
h2 { font-size: 1.125rem; font-weight: 600; letter-spacing: -.015em; }
main > h2, .section-head { margin-block: 2rem .5rem; }
p, li, dd { text-wrap: pretty; }
p { margin-block: .75rem; }
.lede { color: var(--muted); font-size: 1.0625rem; margin-block: .6rem 1.5rem; }
.muted, .status, summary { color: var(--muted); font-size: .90625rem; }
.status { margin: .2rem 0 0; }
.error { color: var(--error); }
time { font-variant-numeric: tabular-nums; }
section, .record { padding-block: .9rem; border-block-end: 1px solid var(--line); }
.record { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: .4rem .75rem; }
.grant-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.record > div { min-width: 0; }
.record strong { font-weight: 600; }
.record > time { color: var(--muted); font-size: .90625rem; }
.facts { margin-block: 1.5rem .65rem; }
.facts > div { display: grid; grid-template-columns: minmax(5.5rem, 30%) minmax(0, 1fr); gap: .75rem; padding-block: .65rem; border-block-end: 1px solid var(--line); }
dt { color: var(--muted); } dd { margin: 0; }
details { margin-block: .25rem; }
summary { cursor: pointer; align-content: center; }
pre, code { font: .90625rem/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
pre { background: var(--surface); border-inline-start: 2px solid var(--line); padding: .75rem 1rem; }
button, input, select { font: inherit; }
button, input:not([type=hidden],[type=radio],[type=checkbox]), select { min-height: 44px; border: 1px solid var(--control-edge); border-radius: .55rem; background: var(--surface); color: var(--text); }
button { min-width: 44px; padding: .5rem .9rem; font-weight: 550; cursor: pointer; user-select: none; }
button.primary { background: var(--action); color: var(--on-action); border-color: var(--action); }
button.quiet { border-color: transparent; background: transparent; text-decoration: underline; text-underline-offset: .18em; }
button, a, summary { touch-action: manipulation; }
a { color: var(--link); text-underline-offset: .18em; display: inline-block; align-content: center; }
a, summary { min-height: 44px; min-width: 44px; padding-block: .5rem; }
header a, header button { font-size: .9rem; }
:is(a, button, input, select, summary):focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
@media (hover: hover) and (pointer: fine) {
  button:not(.primary):hover { background: var(--hover); }
  a:hover { text-decoration-thickness: 2px; }
}
button:active { opacity: .8; }
form { display: inline; }
.read-decision { display: block; margin-block: 1rem; }
fieldset { margin: 0; padding: 0; border: 0; min-inline-size: 0; }
legend { padding: 0; font-weight: 600; }
.durations { display: flex; flex-wrap: wrap; gap: 0 1.5rem; }
.durations label { display: inline-flex; align-items: center; gap: .4rem; min-height: 44px; cursor: pointer; }
.durations input { margin: 0; width: 1.125rem; height: 1.125rem; accent-color: var(--action); }
.decisions { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: .65rem; margin-block: 1rem .5rem; }
.decisions button { width: 100%; }
.fields { display: grid; max-width: 28rem; gap: .4rem; margin-block: 1.5rem; }
.fields label:not(:first-of-type) { margin-block-start: .55rem; }
.fields input:not([type=hidden],[type=checkbox]), select { width: 100%; min-width: 0; padding: .6rem .75rem; }
.fields fieldset label { display: flex; align-items: center; min-height: 44px; gap: .5rem; }
.fields input[type=checkbox] { flex: none; width: 1.125rem; height: 1.125rem; }
.fields button { justify-self: start; margin-block-start: .5rem; }
img { max-width: 100%; border-radius: .45rem; outline: 1px solid var(--image-ring); outline-offset: -1px; }
</style></head><body><header><strong>Messages</strong>${navigation}</header><main>${body}</main></body></html>`;
}
