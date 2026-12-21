/**
 * A tiny stand-in for the DOM plus Obsidian's element helpers, for controller tests
 * in the `node` environment. Events bubble, focus is per document, and each
 * `FakeWindow` owns its own document, so popout behaviour can be told apart.
 */

export interface FakeEvent {
	type: string;
	target: unknown;
	key?: string;
	shiftKey?: boolean;
	clientX?: number;
	defaultPrevented: boolean;
	stopped: boolean;
	preventDefault(): void;
	stopPropagation(): void;
	stopImmediatePropagation(): void;
	[extra: string]: unknown;
}

type Listener = (e: FakeEvent) => void;

export class FakeTarget {
	readonly listeners = new Map<string, Listener[]>();

	addEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}

	removeEventListener(type: string, listener: Listener): void {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter(l => l !== listener));
	}

	count(type: string): number {
		return this.listeners.get(type)?.length ?? 0;
	}

	emit(type: string, init: Record<string, unknown> = {}): FakeEvent {
		const event: FakeEvent = {
			type,
			target: this,
			defaultPrevented: false,
			stopped: false,
			preventDefault() { this.defaultPrevented = true; },
			stopPropagation() { this.stopped = true; },
			stopImmediatePropagation() { this.stopped = true; },
			...init,
		};
		this.deliver(event);
		return event;
	}

	protected deliver(event: FakeEvent): void {
		for (const l of this.listeners.get(event.type) ?? []) l(event);
	}
}

export class FakeWindow extends FakeTarget {
	innerWidth = 1000;
	innerHeight = 800;
	readonly document = new FakeDocument(this);
}

export class FakeDocument extends FakeTarget {
	activeElement: FakeElement | null = null;
	readonly body: FakeElement;

	constructor(readonly defaultView: FakeWindow) {
		super();
		this.body = new FakeElement('body', this);
	}
}

export interface ElementOptions {
	cls?: string;
	text?: string;
	type?: string;
	title?: string;
	placeholder?: string;
	attr?: Record<string, string>;
}

export class FakeElement extends FakeTarget {
	children: FakeElement[] = [];
	parent: FakeElement | null = null;
	readonly classes = new Set<string>();
	readonly attrs: Record<string, string> = {};
	readonly dataset: Record<string, string> = {};
	readonly style: Record<string, string> = {};
	value = '';
	checked = false;
	private ownText = '';
	private readonly migrationListeners: Array<(win: FakeWindow) => void> = [];

	constructor(readonly tagName: string, public doc: FakeDocument, options: ElementOptions = {}) {
		super();
		for (const c of (options.cls ?? '').split(' ')) if (c) this.classes.add(c);
		this.ownText = options.text ?? '';
		for (const key of ['type', 'title', 'placeholder'] as const) {
			if (options[key] !== undefined) this.attrs[key] = options[key];
		}
		Object.assign(this.attrs, options.attr);
	}

	get win(): FakeWindow { return this.doc.defaultView; }
	get textContent(): string { return this.ownText + this.children.map(c => c.textContent).join(''); }
	set textContent(text: string) { this.children = []; this.ownText = text; }
	get title(): string { return this.attrs.title ?? ''; }
	set title(title: string) { this.attrs.title = title; }

	/** Move this subtree into another window, as Obsidian does for popouts. */
	moveTo(win: FakeWindow): void {
		const adopt = (el: FakeElement): void => {
			el.doc = win.document;
			el.children.forEach(adopt);
			el.migrationListeners.forEach(l => l(win));
		};
		adopt(this);
	}

	onWindowMigrated(listener: (win: FakeWindow) => void): () => void {
		this.migrationListeners.push(listener);
		return () => { this.migrationListeners.splice(this.migrationListeners.indexOf(listener), 1); };
	}

	createEl(tag: string, options: ElementOptions | string = {}): FakeElement {
		const el = new FakeElement(tag, this.doc, typeof options === 'string' ? {cls: options} : options);
		return this.appendChild(el);
	}
	createDiv(options?: ElementOptions | string): FakeElement { return this.createEl('div', options); }
	createSpan(options?: ElementOptions | string): FakeElement { return this.createEl('span', options); }

	appendChild(el: FakeElement): FakeElement {
		el.parent = this;
		el.doc = this.doc;
		this.children.push(el);
		return el;
	}

	remove(): void {
		if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
		this.parent = null;
	}

	empty(): void { this.children = []; this.ownText = ''; }
	setText(text: string): void { this.textContent = text; }
	appendText(text: string): void { this.createSpan({text}); }
	setAttribute(name: string, value: string): void { this.attrs[name] = value; }
	getAttribute(name: string): string | null { return this.attrs[name] ?? null; }
	setCssProps(props: Record<string, string>): void { Object.assign(this.style, props); }
	addClass(c: string): void { this.classes.add(c); }
	removeClass(c: string): void { this.classes.delete(c); }
	hasClass(c: string): boolean { return this.classes.has(c); }
	toggleClass(c: string, on: boolean): void { if (on) this.classes.add(c); else this.classes.delete(c); }
	focus(): void { this.doc.activeElement = this; }
	click(): void { this.emit('click'); }
	getBoundingClientRect() { return {left: 0, top: 0, right: 0, bottom: 0}; }

	contains(node: unknown): boolean {
		return node === this || this.children.some(c => c.contains(node));
	}

	/** Every descendant (and this element) carrying `cls`, in document order. */
	findAll(cls: string): FakeElement[] {
		return [...(this.classes.has(cls) ? [this] : []), ...this.children.flatMap(c => c.findAll(cls))];
	}

	find(cls: string): FakeElement {
		const found = this.findAll(cls)[0];
		if (!found) throw new Error(`No element with class "${cls}"`);
		return found;
	}

	protected deliver(event: FakeEvent): void {
		super.deliver(event);
		if (!event.stopped) this.parent?.deliver(event);
	}
}
