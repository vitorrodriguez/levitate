import { z } from 'zod';

// zod 4 compiles validators with `new Function` and, in the extension, merely testing for it already logs a
// Manifest V3 CSP violation. It must come before the first schema.
z.config({ jitless: true });

export const BrowserToolNames = [
  'chrome_group_status',
  'chrome_open_tab',
  'chrome_list_group_tabs',
  'chrome_select_tab',
  'chrome_close_tab',
  'chrome_navigate',
  'chrome_snapshot',
  'chrome_read_page',
  'chrome_dom_query',
  'chrome_dom_action',
  'chrome_upload_file',
  'chrome_screenshot',
  'chrome_click',
  'chrome_type',
  'chrome_press_key',
  'chrome_scroll',
  'chrome_wait',
  'chrome_network_json',
] as const;

export type BrowserToolName = (typeof BrowserToolNames)[number];

export const DomActionStepSchema = z
  .object({
    action: z
      .enum([
        'click',
        'fill',
        'type',
        'press_key',
        'clear',
        'select',
        'choose_option',
        'set_date',
        'check',
        'focus',
        'blur',
        'scroll_into_view',
        'get_value',
        'wait',
      ])
      .describe('Direct DOM/CDP operation to execute on the resolved target element (or wait/key condition).'),
    ref: z
      .string()
      .min(1)
      .optional()
      .describe('Element reference from chrome_snapshot (e*) or chrome_dom_query (d*).'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('Standard CSS selector to locate the element directly in the DOM (no :has-text/:contains).'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional 0-based index when selector matches multiple elements.'),
    textMatch: z
      .string()
      .min(1)
      .optional()
      .describe('Case/diacritic-insensitive visible text, label, placeholder, or aria-label match.'),
    value: z
      .string()
      .optional()
      .describe('Text for "fill"/"type", option text for "select"/"choose_option", or date for "set_date" (YYYY-MM-DD, any field format or calendar).'),
    clearFirst: z
      .boolean()
      .optional()
      .default(false)
      .describe('For "type": select all and clear existing field value via CDP before typing.'),
    charByChar: z
      .boolean()
      .optional()
      .default(false)
      .describe('For "type": dispatch individual trusted CDP keystrokes per character for strict masked inputs.'),
    pressTab: z
      .boolean()
      .optional()
      .default(false)
      .describe('For "type" or "fill": press Tab after input to trigger onBlur lookup/validation (e.g. a zip code that fills in the address).'),
    autoMaskFallback: z
      .boolean()
      .optional()
      .default(true)
      .describe('For "fill": automatically fall back to CDP char-by-char typing in the same step if a strict JS mask rejects/clears the setter value.'),
    key: z
      .string()
      .min(1)
      .optional()
      .describe('Key name for "press_key" action (e.g., "Enter", "Escape", "Tab", "ArrowDown").'),
    modifiers: z
      .array(z.enum(['ctrl', 'alt', 'shift', 'meta']))
      .optional()
      .default([])
      .describe('Optional modifier keys held during "press_key".'),
    filterText: z
      .string()
      .min(1)
      .optional()
      .describe('Optional filter text typed into searchable comboboxes/autocompletes during "choose_option".'),
    optionIndex: z
      .number()
      .int()
      .min(0)
      .max(50)
      .optional()
      .describe('Optional 0-based match index when "choose_option" encounters duplicate options with identical text (e.g. optionIndex: 1 picks the 2nd match).'),
    checked: z
      .boolean()
      .optional()
      .describe('Desired checked state for "check" action (defaults to true).'),
    pressEnter: z
      .boolean()
      .optional()
      .default(false)
      .describe('Whether to dispatch an Enter key sequence after "fill".'),
    blur: z
      .boolean()
      .optional()
      .default(false)
      .describe('Dispatch blur/focusout after fill, clear, select, or choose_option to trigger onBlur validation/lookups.'),
    realClick: z
      .boolean()
      .optional()
      .default(false)
      .describe('Use a trusted CDP mouse click instead of synthetic DOM .click() (useful for JS downloads, "#" links, and strict widgets).'),
    x: z
      .number()
      .optional()
      .describe('Viewport X coordinate for "click" action inside a batch (triggers trusted CDP click).'),
    y: z
      .number()
      .optional()
      .describe('Viewport Y coordinate for "click" action inside a batch (triggers trusted CDP click).'),
    coordSpace: z
      .enum(['css', 'normalized_1000', 'image_px'])
      .optional()
      .default('css')
      .describe('Coordinate space for (x, y) in "click": "css" (default), "normalized_1000", or "image_px".'),
    button: z.enum(['left', 'right']).optional().default('left'),
    clickCount: z.number().int().min(1).max(3).optional().default(1),
    ms: z
      .number()
      .int()
      .min(50)
      .max(10000)
      .optional()
      .describe(
        'Maximum delay in ms when action is "wait". Smart by default: returns early once the page changed after the previous step and then stayed quiet (no DOM mutations, no visible spinner) for ~300ms; waits the full ms if nothing changed. Set exact: true for a fixed sleep.'
      ),
    exact: z
      .boolean()
      .optional()
      .describe('With "wait" + "ms": always sleep the full ms (disables smart early return).'),
    waitForGone: z
      .boolean()
      .optional()
      .default(false)
      .describe('When action is "wait", wait until the matching selector/textMatch disappears or becomes hidden (e.g. loading spinner).'),
    waitForEnabled: z
      .boolean()
      .optional()
      .default(false)
      .describe('When action is "wait", wait until the target ref/selector/textMatch becomes visible and enabled (!disabled / aria-disabled != "true").'),
    download: z
      .boolean()
      .optional()
      .default(false)
      .describe('When action is "wait", wait for a browser download triggered by the previous step to finish.'),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(15000)
      .optional()
      .describe('Timeout in ms for "choose_option" (default 4000) or "wait" condition (default 5000).'),
  })
  .refine(
    (v) =>
      v.action === 'wait'
        ? Boolean(v.ms || v.selector || v.textMatch || v.download || (v.waitForEnabled && v.ref))
        : v.action === 'press_key'
          ? Boolean(v.key && v.key.trim())
          : v.action === 'type'
            ? typeof v.value === 'string'
            : v.action === 'click' && typeof v.x === 'number' && typeof v.y === 'number'
              ? true
              : Boolean(v.ref || v.selector || v.textMatch),
    {
      message:
        'Provide a target locator ("ref", "selector", or "textMatch"), (x, y) for "click", "value" for "type", "key" for "press_key", or for "wait" provide "ms", "selector", "textMatch", "download", or "waitForEnabled" + "ref".',
    }
  )
  .refine((v) => v.action !== 'choose_option' || Boolean(v.value && v.value.trim()), {
    message: 'For "choose_option" action, provide the target option text in "value".',
  })
  .refine((v) => v.action !== 'set_date' || /^\d{4}-\d{2}(?:-\d{2}(?:T\d{2}:\d{2})?)?$/.test(v.value ?? ''), {
    message: 'For "set_date", "value" must be YYYY-MM-DD (YYYY-MM for a month field, YYYY-MM-DDTHH:MM for date and time).',
  })
  .refine((v) => v.action !== 'set_date' || !(v.pressEnter || v.pressTab), {
    // The key would go out before the date is checked, and would send the wrong one.
    message: '"set_date" does not press keys. Add a "press_key" step after it.',
  });

export type DomActionStep = z.infer<typeof DomActionStepSchema>;

export const UploadFileItemSchema = z
  .object({
    ref: z
      .string()
      .min(1)
      .optional()
      .describe('Element reference from chrome_snapshot (e*) or chrome_dom_query (d*).'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('CSS selector locating the <input type="file"> (or its single-file wrapper).'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional 0-based index when selector matches multiple file inputs.'),
    textMatch: z
      .string()
      .min(1)
      .optional()
      .describe('Case/diacritic-insensitive label or upload-card heading text identifying the file input.'),
    paths: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe('Absolute local file path(s) to attach to this <input type="file"> element.'),
  })
  .refine((v) => Boolean(v.ref || v.selector || v.textMatch), {
    message: 'Each upload item requires "ref", "selector", or "textMatch".',
  });

export type UploadFileItem = z.infer<typeof UploadFileItemSchema>;

export const TOOL_INPUT_SHAPES = {
  chrome_group_status: {},
  chrome_open_tab: {
    url: z
      .string()
      .optional()
      .describe('Optional http/https URL to open inside the managed AGY tab group.'),
    active: z
      .boolean()
      .optional()
      .default(false)
      .describe('Tabs open in the background and work there without being shown. true also shows the tab in its window, but never replaces a tab the person is using. To show something to the person, use chrome_select_tab with focusWindow=true.'),
    waitUntil: z
      .enum(['load', 'domcontentloaded'])
      .optional()
      .default('domcontentloaded')
      .describe('Navigation completion signal; defaults to "domcontentloaded" for faster loads (pass "load" only if full subresource load is required).'),
    returnStateAfter: z
      .enum(['none', 'page_summary', 'lists', 'tables'])
      .optional()
      .default('page_summary')
      .describe('Post-load DOM summary returned inline (defaults to "page_summary" when url is provided; pass "none" to skip).'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector scoping returnStateAfter.'),
    reuseIfAtLimit: z
      .boolean()
      .optional()
      .default(true)
      .describe('When the group is at maxGroupTabs, automatically recycle the least-recently-used non-active helper tab opened by tools instead of failing with TAB_LIMIT_REACHED.'),
  },
  chrome_list_group_tabs: {},
  chrome_select_tab: {
    tabId: z.number().int().positive().describe('Tab ID belonging to the managed AGY group.'),
    focusWindow: z
      .boolean()
      .optional()
      .default(false)
      .describe('Bring this tab and its window in front of the person. Only when the person asked to see it; every tool works on background tabs.'),
  },
  chrome_close_tab: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Single Tab ID belonging to the managed AGY group.'),
    tabIds: z
      .array(z.number().int().positive())
      .min(1)
      .max(50)
      .optional()
      .describe('Optional batch of managed group tab IDs to close in one call.'),
  },
  chrome_navigate: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    url: z.string().min(1).describe('Destination http/https URL.'),
    waitUntil: z
      .enum(['load', 'domcontentloaded'])
      .optional()
      .default('domcontentloaded')
      .describe('Navigation completion signal; defaults to "domcontentloaded" for faster loads (pass "load" only if full subresource load is required).'),
    returnStateAfter: z
      .enum(['none', 'page_summary', 'lists', 'tables'])
      .optional()
      .default('page_summary')
      .describe('Post-load DOM summary returned inline (defaults to "page_summary"; pass "none" to skip).'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector scoping returnStateAfter.'),
  },
  chrome_snapshot: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    selector: z
      .string()
      .optional()
      .describe('Optional CSS selector to scope interactive element inspection inside a container.'),
    viewportOnly: z
      .boolean()
      .optional()
      .default(false)
      .describe('Only include interactive elements intersecting the current viewport.'),
    maxElements: z
      .number()
      .int()
      .min(1)
      .max(300)
      .optional()
      .default(120)
      .describe('Maximum number of interactive element refs to return.'),
    includeText: z
      .boolean()
      .optional()
      .default(true)
      .describe('Whether to include a concise visible page text excerpt.'),
  },
  chrome_read_page: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    maxChars: z
      .number()
      .int()
      .min(100)
      .max(20000)
      .optional()
      .default(5000)
      .describe('Maximum characters of extracted readable text (defaults to 5000; capped at 20000).'),
    selector: z
      .string()
      .optional()
      .describe('Optional CSS selector to scope readable text extraction.'),
    filterText: z
      .string()
      .optional()
      .describe('Case/diacritic-insensitive line filter (supports "|" for OR terms).'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe('Character offset for paginated text extraction.'),
  },
  chrome_dom_query: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    mode: z
      .enum(['auto', 'elements', 'tables', 'lists', 'inputs', 'page_state', 'ax_tree', 'find'])
      .optional()
      .default('auto')
      .describe('DOM/CDP extraction mode: page_state (universal 1-call radar), find (ranked semantic/icon search returning top interactive d* refs), ax_tree (native C++ CDP Accessibility Tree with ax* backendNodeId refs), auto, elements, tables, lists, or inputs.'),
    selector: z
      .string()
      .optional()
      .describe('Optional CSS selector for container scoping or direct element matching.'),
    containsText: z
      .string()
      .optional()
      .describe('Case/diacritic-insensitive text filter keeping matching items (supports "|" OR terms).'),
    excludeText: z
      .string()
      .optional()
      .describe('Case/diacritic-insensitive text filter excluding matching items (supports "|" OR terms).'),
    fields: z
      .record(z.string(), z.string())
      .optional()
      .describe('Optional map of fieldName -> selector (supports "@attr" or "subselector@attr") extracted per item.'),
    includeRefs: z
      .boolean()
      .optional()
      .default(true)
      .describe('Assign clickable d* element references for follow-up actions.'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(200)
      .optional()
      .default(50)
      .describe('Maximum matched items to return per call.'),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .default(0)
      .describe('Item offset for pagination.'),
    maxItemChars: z
      .number()
      .int()
      .min(40)
      .max(2000)
      .optional()
      .default(400)
      .describe('Maximum characters for each item summary text.'),
  },
  chrome_dom_action: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    actions: z
      .array(DomActionStepSchema)
      .min(1)
      .max(25)
      .describe('Ordered batch of 1 to 25 direct DOM actions/waits executed sequentially in one roundtrip.'),
    stopOnError: z
      .boolean()
      .optional()
      .default(true)
      .describe('Stop batch execution immediately if any step fails.'),
    settleMs: z
      .number()
      .int()
      .min(0)
      .max(3000)
      .optional()
      .describe('Optional settle delay in ms after batch completion (defaults to 60ms when returnStateAfter="none", or 150ms when reading post-batch state).'),
    returnStateAfter: z
      .enum(['none', 'inputs', 'page_summary', 'diff', 'ax_tree', 'text', 'diff_and_text', 'tables', 'find'])
      .optional()
      .default('none')
      .describe('State read after the batch, in the same response: "page_summary", compact "diff", "ax_tree", "inputs", readable "text", "diff_and_text", "tables", or "find" (ranked controls matching afterStateContainsText).'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('CSS selector scoping returnStateAfter (e.g. "main" or "[role=dialog]").'),
    afterStateContainsText: z
      .string()
      .min(1)
      .optional()
      .describe('Text filter for "tables" rows and "find" (required for "find"); "|" means OR.'),
    afterStateMaxChars: z
      .number()
      .int()
      .min(200)
      .max(8000)
      .optional()
      .default(2500)
      .describe('Maximum characters returned when returnStateAfter includes "text" or "diff_and_text" (defaults to 2500).'),
  },
  chrome_upload_file: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    ref: z
      .string()
      .min(1)
      .optional()
      .describe('Element reference from chrome_snapshot (e*) or chrome_dom_query (d*).'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('CSS selector locating the <input type="file"> (or its single-file wrapper).'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional 0-based index when selector matches multiple file inputs.'),
    textMatch: z
      .string()
      .min(1)
      .optional()
      .describe('Case/diacritic-insensitive label or upload-card heading text identifying the file input.'),
    paths: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .optional()
      .describe('Absolute local file path(s) to attach to the single targeted <input type="file"> element.'),
    items: z
      .array(UploadFileItemSchema)
      .min(1)
      .max(30)
      .optional()
      .describe('Optional batch of 1 to 30 file-input assignments executed sequentially in a single tool call.'),
  },
  chrome_screenshot: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    fullPage: z
      .boolean()
      .optional()
      .default(false)
      .describe('Capture the entire scrollable document instead of only the viewport.'),
    format: z
      .enum(['jpeg', 'png'])
      .optional()
      .default('jpeg')
      .describe('Image encoding format.'),
    savePath: z
      .string()
      .min(1)
      .optional()
      .describe('Optional absolute local .jpg/.jpeg/.png file path where the bridge daemon saves the screenshot directly to disk.'),
    returnImage: z
      .boolean()
      .optional()
      .describe('Whether to include the base64 image in the MCP response (defaults to false when savePath is set for 0 visual tokens, and true otherwise).'),
    maxWidth: z
      .number()
      .int()
      .min(320)
      .max(3840)
      .optional()
      .describe('Max output width in px for viewport screenshots returned to the model (defaults to 1280 when returning image).'),
    scale: z
      .number()
      .min(0.25)
      .max(1)
      .optional()
      .describe('Explicit output scale factor (0.25..1.0); overrides maxWidth.'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector to crop the screenshot to a single visible element (e.g. chart or card).'),
    region: z
      .object({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().positive(),
        height: z.number().positive(),
      })
      .optional()
      .describe('Optional CSS viewport crop rectangle { x, y, width, height }.'),
    annotate: z
      .boolean()
      .optional()
      .default(false)
      .describe('Set-of-Marks visual grounding: draw temporary [d1]..[dN] ref badges over visible interactive controls before capture and return their legend so you can click by ref instead of guessing x/y.'),
  },
  chrome_click: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    ref: z
      .string()
      .optional()
      .describe('Element reference from chrome_snapshot (e*) or chrome_dom_query (d*).'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('Standard CSS selector to locate and click via trusted CDP mouse event (no snapshot needed).'),
    textMatch: z
      .string()
      .min(1)
      .optional()
      .describe('Visible button/link text, label, or aria-label to locate and click via trusted CDP mouse event.'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional 0-based index when selector matches multiple elements.'),
    x: z.number().optional().describe('Viewport X coordinate if ref/selector/textMatch is not used.'),
    y: z.number().optional().describe('Viewport Y coordinate if ref/selector/textMatch is not used.'),
    coordSpace: z
      .enum(['css', 'normalized_1000', 'image_px'])
      .optional()
      .default('css')
      .describe(
        'Coordinate space for raw (x, y): "css" = CSS viewport pixels (default); "normalized_1000" = 0..1000 normalized screenshot coords; "image_px" = raw physical image pixels divided by devicePixelRatio.'
      ),
    button: z.enum(['left', 'right']).optional().default('left'),
    clickCount: z.number().int().min(1).max(3).optional().default(1),
    returnStateAfter: z
      .enum(['none', 'page_summary', 'diff', 'text'])
      .optional()
      .default('none')
      .describe('Optional post-click DOM summary/diff/text returned inline to save a follow-up turn.'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector scoping returnStateAfter.'),
  },
  chrome_type: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    ref: z
      .string()
      .optional()
      .describe('Optional element reference from chrome_snapshot/chrome_dom_query to focus before typing.'),
    selector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector to locate and focus the target field before typing.'),
    textMatch: z
      .string()
      .min(1)
      .optional()
      .describe('Optional label, placeholder, or aria-label match to locate and focus the target field.'),
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Optional 0-based index when selector matches multiple elements.'),
    text: z.string().describe('Text to type into the focused or targeted element.'),
    clearFirst: z
      .boolean()
      .optional()
      .default(false)
      .describe('Select all and clear existing field value before typing.'),
    pressEnter: z
      .boolean()
      .optional()
      .default(false)
      .describe('Press Enter after typing completes.'),
    pressTab: z
      .boolean()
      .optional()
      .default(false)
      .describe('Press Tab after typing to trigger onBlur lookup/validation (e.g. a zip code that fills in the address).'),
    charByChar: z
      .boolean()
      .optional()
      .default(false)
      .describe('Dispatch individual trusted keystrokes per character for strict masked inputs.'),
    returnStateAfter: z
      .enum(['none', 'page_summary', 'diff', 'text'])
      .optional()
      .default('none')
      .describe('Optional post-typing DOM summary/diff/text returned inline to save a follow-up turn.'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector scoping returnStateAfter.'),
  },
  chrome_press_key: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    key: z.string().min(1).describe('Key name (e.g., "Enter", "Escape", "Tab", "ArrowDown").'),
    modifiers: z
      .array(z.enum(['ctrl', 'alt', 'shift', 'meta']))
      .optional()
      .default([])
      .describe('Optional modifier keys held during keypress.'),
  },
  chrome_scroll: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    direction: z.enum(['up', 'down', 'left', 'right']).describe('Scroll direction.'),
    amount: z
      .number()
      .int()
      .min(50)
      .max(5000)
      .optional()
      .default(500)
      .describe('Scroll distance in pixels.'),
    ref: z
      .string()
      .optional()
      .describe('Optional element reference to scroll instead of the document viewport.'),
  },
  chrome_wait: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    ms: z
      .number()
      .int()
      .min(50)
      .max(30000)
      .optional()
      .describe('Maximum delay in milliseconds (smart by default: returns early once page settles; pass exact=true for fixed sleep).'),
    exact: z
      .boolean()
      .optional()
      .default(false)
      .describe('With "ms": sleep the full fixed duration instead of returning early on page settle.'),
    selector: z
      .string()
      .optional()
      .describe('CSS selector to wait for inside the page.'),
    text: z
      .string()
      .optional()
      .describe('Visible text substring to wait for inside the page.'),
    download: z
      .boolean()
      .optional()
      .default(false)
      .describe('Wait for a browser download to complete and return its filename, bytes, path, and state.'),
    timeoutMs: z
      .number()
      .int()
      .min(100)
      .max(30000)
      .optional()
      .default(10000)
      .describe('Maximum wait timeout when waiting for selector, text, or download.'),
    returnStateAfter: z
      .enum(['none', 'page_summary', 'diff', 'text'])
      .optional()
      .default('none')
      .describe('Optional post-wait DOM summary/diff/text returned inline to save a follow-up turn.'),
    afterStateSelector: z
      .string()
      .min(1)
      .optional()
      .describe('Optional CSS selector scoping returnStateAfter.'),
  },
  chrome_network_json: {
    tabId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Target group tab ID. Defaults to the last group tab this session used.'),
    action: z
      .enum(['start', 'list', 'read', 'clear', 'stop'])
      .optional()
      .default('list')
      .describe('Opt-in read-only JSON network capture action: start, list, read, clear, or stop.'),
    requestId: z
      .string()
      .min(1)
      .optional()
      .describe('Captured requestId from action="list" to read.'),
    urlContains: z
      .string()
      .min(1)
      .optional()
      .describe('Optional case-insensitive URL substring filter for "list" or latest match in "read".'),
    jsonPath: z
      .string()
      .min(1)
      .optional()
      .describe('Optional dot-separated JSON path to extract (e.g. "data.series").'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .default(20)
      .describe('Max captured requests returned by action="list".'),
    maxChars: z
      .number()
      .int()
      .min(200)
      .max(20000)
      .optional()
      .default(8000)
      .describe('Max sanitized JSON characters returned by action="read".'),
  },
} as const;

export const TOOL_SCHEMAS = {
  chrome_group_status: z.object(TOOL_INPUT_SHAPES.chrome_group_status),
  chrome_open_tab: z.object(TOOL_INPUT_SHAPES.chrome_open_tab),
  chrome_list_group_tabs: z.object(TOOL_INPUT_SHAPES.chrome_list_group_tabs),
  chrome_select_tab: z.object(TOOL_INPUT_SHAPES.chrome_select_tab),
  chrome_close_tab: z.object(TOOL_INPUT_SHAPES.chrome_close_tab).refine(
    (v) => typeof v.tabId === 'number' || (Array.isArray(v.tabIds) && v.tabIds.length > 0),
    { message: 'Provide "tabId" or a non-empty "tabIds" array.' }
  ),
  chrome_navigate: z.object(TOOL_INPUT_SHAPES.chrome_navigate),
  chrome_snapshot: z.object(TOOL_INPUT_SHAPES.chrome_snapshot),
  chrome_read_page: z.object(TOOL_INPUT_SHAPES.chrome_read_page),
  chrome_dom_query: z.object(TOOL_INPUT_SHAPES.chrome_dom_query),
  chrome_dom_action: z.object(TOOL_INPUT_SHAPES.chrome_dom_action).refine(
    (v) => v.returnStateAfter !== 'find' || Boolean(v.afterStateContainsText?.trim()),
    { message: 'returnStateAfter="find" needs "afterStateContainsText". Nothing was done.' }
  ),
  chrome_upload_file: z.object(TOOL_INPUT_SHAPES.chrome_upload_file).refine(
    (v) =>
      (Array.isArray(v.items) && v.items.length > 0) ||
      (Array.isArray(v.paths) && v.paths.length > 0 && Boolean(v.ref || v.selector || v.textMatch)),
    {
      message:
        'Provide "items" (batch) OR "paths" together with at least one target locator ("ref", "selector", or "textMatch").',
    }
  ),
  chrome_screenshot: z.object(TOOL_INPUT_SHAPES.chrome_screenshot),
  chrome_click: z.object(TOOL_INPUT_SHAPES.chrome_click).refine(
    (v) =>
      Boolean(v.ref || v.selector || v.textMatch) ||
      (typeof v.x === 'number' && typeof v.y === 'number'),
    { message: 'Provide "ref", "selector", "textMatch", or numeric "x" and "y" coordinates.' }
  ),
  chrome_type: z.object(TOOL_INPUT_SHAPES.chrome_type),
  chrome_press_key: z.object(TOOL_INPUT_SHAPES.chrome_press_key),
  chrome_scroll: z.object(TOOL_INPUT_SHAPES.chrome_scroll),
  chrome_wait: z.object(TOOL_INPUT_SHAPES.chrome_wait),
  chrome_network_json: z.object(TOOL_INPUT_SHAPES.chrome_network_json),
} as const;

export const TOOL_DESCRIPTIONS: Record<BrowserToolName, string> = {
  chrome_group_status:
    'Return Levitate Tab Group status, safety mode, and managed tabs (with adopt hint if empty).',
  chrome_open_tab:
    'Open or reuse a tab in the Levitate group (waitUntil="domcontentloaded", returnStateAfter="page_summary", reuseIfAtLimit=true). Prefer chrome_navigate on the same tab for sequential reads.',
  chrome_list_group_tabs:
    'List tabs inside the isolated Levitate Tab Group.',
  chrome_select_tab:
    'Make a group tab the default target of the next calls, without showing it. focusWindow=true also brings it in front of the person.',
  chrome_close_tab:
    'Close one (tabId) or multiple (tabIds) tabs in the Levitate Tab Group.',
  chrome_navigate:
    'Navigate a group tab to an http/https URL (waitUntil="domcontentloaded", returnStateAfter="page_summary" by default).',
  chrome_snapshot:
    'Inspect interactive elements in a group tab and assign e* refs + text excerpt.',
  chrome_read_page:
    'Extract readable text (default 5000 chars; use selector/filterText/offset to avoid large dumps).',
  chrome_dom_query:
    'Query DOM/AXTree in one call: page_state (headings, alerts, inputs/files/pickers, open options, buttons, previews), find (fast ranked semantic+icon search), ax_tree (CDP Accessibility Tree with ax* refs), tables, lists, inputs, or elements.',
  chrome_dom_action:
    'Run 1-25 SPA-safe DOM/CDP actions/waits in one batch (click/fill/type/press_key/clear/select/choose_option/set_date/check/scroll_into_view/wait or click by x/y; supports d*/e*/ax* refs; fill auto-falls back to CDP charByChar on strict masks; returnStateAfter="page_summary"|"diff"|"ax_tree"|"inputs"|"text"|"diff_and_text"|"tables"|"find").',
  chrome_upload_file:
    'Attach local file(s) to one <input type="file"> or batch up to 30 items via CDP.',
  chrome_screenshot:
    'Capture tab screenshot via CDP (default maxWidth=1280; supports annotate=true Set-of-Marks [dN] badges, selector/region crop, or savePath with returnImage=false for 0 visual tokens).',
  chrome_click:
    'Trusted CDP click by ref, CSS selector, textMatch, or coordinates (css, normalized_1000, image_px).',
  chrome_type:
    'Type via CDP into focused/targeted element (clearFirst, charByChar for masks, pressTab/pressEnter).',
  chrome_press_key:
    'Dispatch keyboard key press (with optional modifiers) to a group tab.',
  chrome_scroll:
    'Scroll the page or a referenced element in a group tab.',
  chrome_wait:
    'Wait for ms, CSS selector, visible text, or browser download completion (download=true).',
  chrome_network_json:
    'Opt-in read-only capture of XHR/Fetch JSON responses in a group tab (start/list/read/clear/stop), with recursive secret redaction for reading chart/API data.',
};

export const MUTATING_TOOLS: ReadonlySet<BrowserToolName> = new Set([
  'chrome_open_tab',
  'chrome_select_tab',
  'chrome_close_tab',
  'chrome_navigate',
  'chrome_dom_action',
  'chrome_upload_file',
  'chrome_click',
  'chrome_type',
  'chrome_press_key',
  'chrome_scroll',
]);

export interface ToolTelemetry {
  domMs?: number;
  cdpMs?: number;
  navMs?: number;
  scannedNodes?: number;
  shadowRoots?: number;
  imageBytes?: number;
  imageWidth?: number;
  imageHeight?: number;
  imageScale?: number;
  estimatedImageTokens?: number;
  diffMode?: 'full' | 'diff';
  diffSavedLines?: number;
  waitedMs?: number;
  waitEarlyCount?: number;
  waitTimeoutCount?: number;
  waitReason?: 'settled' | 'no_change' | 'inflight' | 'busy' | 'mutating' | 'exact';
  autoMaskFallbacks?: number;
  fallbackViewport?: boolean;
  axNodes?: number;
  backendFastPath?: number;
  /**
   * Chrome did not let the page work in the background: the tab was shown in the group's window ('shown')
   * or not, because the person is using that window ('person_tab').
   */
  backgroundFallback?: 'shown' | 'person_tab';
  annotatedRefs?: number;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  data?: unknown;
  image?: {
    base64: string;
    mimeType: 'image/png' | 'image/jpeg';
  };
  error?: string;
  telemetry?: ToolTelemetry;
}

export function isBrowserToolName(name: string): name is BrowserToolName {
  return (BrowserToolNames as readonly string[]).includes(name);
}
