import {describe, it, expect, vi} from 'vitest';
import type {PermissionUpdate} from '../src/agentService';
import {resolveToolApprovalPresentation, ToolApprovalModal, type ToolApprovalRequest} from '../src/modals/toolApprovalModal';

// ---------------------------------------------------------------------------
// resolveToolApprovalPresentation — the pure hint->presentation mapping for
// ToolApprovalModal (issue #268). Covers the three ACs: suppressAlwaysAllowRule
// hides the permanent-rule affordance and stops Allow from widening beyond the
// single call, defaultToNo moves initial focus/default-styling to Deny, and
// with neither hint the modal behaves exactly as it did before (#193/#197).
// ---------------------------------------------------------------------------

describe('resolveToolApprovalPresentation', () => {
	it('with no hints: shows Always allow, Allow attaches updatedPermissions, Allow is the default CTA and gets focus (AC-3)', () => {
		const presentation = resolveToolApprovalPresentation({});

		expect(presentation).toEqual({
			showAlwaysAllow: true,
			suppressedNote: undefined,
			allowUpdatedPermissions: true,
			focusButton: 'allow',
			allowIsDefaultCta: true,
		});
	});

	it('suppressAlwaysAllowRule: hides Always allow and its rule preview, and Allow does not attach updatedPermissions (AC-1)', () => {
		const presentation = resolveToolApprovalPresentation({suppressAlwaysAllowRule: true});

		expect(presentation.showAlwaysAllow).toBe(false);
		expect(presentation.allowUpdatedPermissions).toBe(false);
		expect(presentation.suppressedNote).toBeTruthy();
	});

	it('suppressAlwaysAllowRule alone leaves focus/CTA styling untouched (independent of defaultToNo)', () => {
		const presentation = resolveToolApprovalPresentation({suppressAlwaysAllowRule: true});

		expect(presentation.focusButton).toBe('allow');
		expect(presentation.allowIsDefaultCta).toBe(true);
	});

	it('defaultToNo: focuses Deny and Allow is not the default CTA (AC-2)', () => {
		const presentation = resolveToolApprovalPresentation({defaultToNo: true});

		expect(presentation.focusButton).toBe('deny');
		expect(presentation.allowIsDefaultCta).toBe(false);
	});

	it('defaultToNo alone leaves Always allow untouched (independent of suppressAlwaysAllowRule)', () => {
		const presentation = resolveToolApprovalPresentation({defaultToNo: true});

		expect(presentation.showAlwaysAllow).toBe(true);
		expect(presentation.allowUpdatedPermissions).toBe(true);
	});

	it('both hints set: combines both effects', () => {
		const presentation = resolveToolApprovalPresentation({defaultToNo: true, suppressAlwaysAllowRule: true});

		expect(presentation).toEqual({
			showAlwaysAllow: false,
			suppressedNote: "Claude Code doesn't allow a permanent rule for this action.",
			allowUpdatedPermissions: false,
			focusButton: 'deny',
			allowIsDefaultCta: false,
		});
	});

	it('treats explicit false the same as undefined for both hints', () => {
		const explicitFalse = resolveToolApprovalPresentation({defaultToNo: false, suppressAlwaysAllowRule: false});
		const omitted = resolveToolApprovalPresentation({});

		expect(explicitFalse).toEqual(omitted);
	});
});

interface FakeEl {
	text: string;
	children: FakeEl[];
	click?: () => void;
}

function fakeElement(text = ''): FakeEl {
	const el: FakeEl & Record<string, unknown> = {text, children: []};
	const child = (opts?: {text?: string}) => {
		const next = fakeElement(opts?.text);
		el.children.push(next);
		return next;
	};
	el.createEl = (_tag: string, opts?: {text?: string}) => child(opts);
	el.createDiv = child;
	el.createSpan = child;
	el.appendText = (value: string) => { child({text: value}); };
	el.addEventListener = (_type: string, handler: () => void) => { el.click = handler; };
	el.empty = el.addClass = el.focus = () => {};
	return el;
}

const flatten = (el: FakeEl): FakeEl[] => [el, ...el.children.flatMap(flatten)];

function openModal(request: Partial<ToolApprovalRequest> = {}) {
	const modal = new ToolApprovalModal({} as never, {toolName: 'Edit', input: {}, toolUseID: 't', ...request});
	const content = fakeElement();
	(modal as unknown as {contentEl: FakeEl}).contentEl = content;
	modal.open();
	modal.onOpen();
	const button = (label: string) => flatten(content).find(e => e.text === label && e.click)!;
	const text = () => flatten(content).map(e => e.text).join('');
	return {modal, button, text};
}

const suggestions: PermissionUpdate[] = [
	{type: 'setMode', mode: 'acceptEdits', destination: 'session'},
	{type: 'addDirectories', directories: ['/outside'], destination: 'localSettings'},
	{type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{toolName: 'Read', ruleContent: '//outside/**'}]},
];

describe('ToolApprovalModal: what an approval forwards', () => {
	for (const label of ['Allow', 'Always allow']) {
		it(`${label} forwards only the displayed allow rules, scoped to the session`, async () => {
			const {modal, button, text} = openModal({suggestions});
			expect(text()).toContain('Read(//outside/**)');
			button(label).click!();

			const {result} = await modal.promise;

			expect(result).toMatchObject({behavior: 'allow'});
			expect((result as {updatedPermissions?: unknown}).updatedPermissions).toEqual([{...suggestions[2], destination: 'session'}]);
		});
	}

	it('omits updatedPermissions when nothing displayable was suggested', async () => {
		const {modal, button} = openModal({suggestions: [suggestions[0]!]});
		button('Allow').click!();

		expect((await modal.promise).result).not.toHaveProperty('updatedPermissions');
	});

	it('says which other conversation is asking', () => {
		expect(openModal({otherConversation: {name: 'Tidy notes'}}).text()).toContain('another conversation: Tidy notes');
		expect(openModal().text()).not.toContain('another conversation');
	});
});

describe('ToolApprovalModal: abort signal', () => {
	it('denies and closes when the request is aborted while open', async () => {
		const controller = new AbortController();
		const {modal} = openModal({signal: controller.signal, suggestions});
		const close = vi.spyOn(modal, 'close');

		controller.abort();

		expect(await modal.promise).toMatchObject({result: {behavior: 'deny'}, persistRules: []});
		expect(close).toHaveBeenCalled();
	});

	it('persists nothing for an Always allow clicked after the abort', async () => {
		const controller = new AbortController();
		const {modal, button} = openModal({signal: controller.signal, suggestions});
		controller.abort();
		button('Always allow').click!();

		expect((await modal.promise).persistRules).toEqual([]);
	});

	it('settles with a deny when the request was aborted before opening', async () => {
		const controller = new AbortController();
		controller.abort();
		const modal = new ToolApprovalModal({} as never, {toolName: 'Edit', input: {}, toolUseID: 't', signal: controller.signal});
		modal.open();

		expect((await modal.promise).result.behavior).toBe('deny');
	});
});
