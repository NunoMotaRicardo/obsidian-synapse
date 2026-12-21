import {App, Modal, TFolder, setIcon} from 'obsidian';

export class FolderTreeModal extends Modal {
	private readonly onSelect: (folder: TFolder) => void;
	private readonly currentPath: string;
	private collapsed: Set<string>;
	private searchInput!: HTMLInputElement;
	private listContainer!: HTMLElement;
	/** Folder whose toggle gets focus back after the tree is rebuilt. */
	private refocusToggle: string | null = null;

	constructor(app: App, currentPath: string, onSelect: (folder: TFolder) => void) {
		super(app);
		this.onSelect = onSelect;
		this.currentPath = currentPath;
		this.collapsed = new Set<string>();
		this.collapseAllBelow(this.app.vault.getRoot(), 1);
		// Ensure current path is visible
		if (currentPath) {
			const parts = currentPath.split('/');
			for (let i = 1; i <= parts.length; i++) {
				this.collapsed.delete(parts.slice(0, i).join('/'));
			}
		}
		this.collapsed.delete('/');
	}

	onOpen(): void {
		const {contentEl} = this;
		contentEl.addClass('synapse-scope-modal');

		contentEl.createEl('h3', {cls: 'synapse-modal-title', text: 'Select working directory'});

		this.searchInput = contentEl.createEl('input', {
			type: 'text',
			placeholder: 'Filter folders…',
			cls: 'synapse-scope-search',
		});
		this.searchInput.addEventListener('input', () => this.renderTree());

		this.listContainer = contentEl.createDiv({cls: 'synapse-scope-tree'});

		this.renderTree();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private renderTree(): void {
		this.listContainer.empty();
		const filter = this.searchInput.value.toLowerCase();
		const root = this.app.vault.getRoot();

		// Root node
		const rootRow = this.listContainer.createDiv({cls: 'synapse-scope-item'});
		if (this.currentPath === '') rootRow.addClass('is-active');

		this.renderToggle(rootRow, '/', this.app.vault.getName());

		// The row handles the click; the button makes it reachable by keyboard.
		const pick = rootRow.createEl('button', {cls: 'synapse-scope-pick', attr: {type: 'button'}});
		const iconSpan = pick.createSpan({cls: 'synapse-scope-icon'});
		setIcon(iconSpan, 'vault');

		pick.createSpan({text: this.app.vault.getName(), cls: 'synapse-scope-name synapse-scope-root-name'});

		rootRow.addEventListener('click', () => {
			this.onSelect(root);
			this.close();
		});

		if (!this.collapsed.has('/')) {
			this.renderFolder(root, this.listContainer, 1, filter);
		}
	}

	private renderFolder(folder: TFolder, parent: HTMLElement, depth: number, filter: string): void {
		const children = [...folder.children]
			.filter((c): c is TFolder => c instanceof TFolder && !c.name.startsWith('.'))
			.sort((a, b) => a.name.localeCompare(b.name));

		for (const child of children) {
			const matchesFilter = !filter || child.path.toLowerCase().includes(filter);
			const hasMatch = this.hasMatchingDescendants(child, filter);
			if (!matchesFilter && !hasMatch) continue;

			const row = parent.createDiv({cls: 'synapse-scope-item'});
			row.style.paddingLeft = `${depth * 20 + 8}px`;
			if (child.path === this.currentPath) row.addClass('is-active');

			const hasSubfolders = child.children.some(c => c instanceof TFolder && !c.name.startsWith('.'));
			if (hasSubfolders) {
				this.renderToggle(row, child.path, child.name);
			} else {
				row.createSpan({cls: 'synapse-scope-toggle synapse-scope-toggle-spacer'});
			}

			const pick = row.createEl('button', {cls: 'synapse-scope-pick', attr: {type: 'button'}});
			const iconEl = pick.createSpan({cls: 'synapse-scope-icon'});
			setIcon(iconEl, 'folder');

			pick.createSpan({text: child.name, cls: 'synapse-scope-name'});

			row.addEventListener('click', () => {
				this.onSelect(child);
				this.close();
			});

			if (hasSubfolders && !this.collapsed.has(child.path)) {
				this.renderFolder(child, parent, depth + 1, filter);
			}
		}
	}

	private renderToggle(row: HTMLElement, key: string, name: string): void {
		const collapsed = this.collapsed.has(key);
		const toggle = row.createEl('button', {
			cls: 'synapse-scope-toggle',
			attr: {type: 'button', 'aria-label': `${collapsed ? 'Expand' : 'Collapse'} ${name}`, 'aria-expanded': String(!collapsed)},
		});
		setIcon(toggle, collapsed ? 'chevron-right' : 'chevron-down');
		toggle.addEventListener('click', (e) => {
			e.stopPropagation();
			if (this.collapsed.has(key)) this.collapsed.delete(key);
			else this.collapsed.add(key);
			this.refocusToggle = key;
			this.renderTree();
		});
		if (this.refocusToggle === key) {
			this.refocusToggle = null;
			toggle.focus();
		}
	}

	private hasMatchingDescendants(folder: TFolder, filter: string): boolean {
		if (!filter) return true;
		for (const child of folder.children) {
			if (!(child instanceof TFolder) || child.name.startsWith('.')) continue;
			if (child.path.toLowerCase().includes(filter)) return true;
			if (this.hasMatchingDescendants(child, filter)) return true;
		}
		return false;
	}

	private collapseAllBelow(folder: TFolder, maxDepth: number, current = 0): void {
		for (const child of folder.children) {
			if (child instanceof TFolder) {
				if (current >= maxDepth) this.collapsed.add(child.path);
				this.collapseAllBelow(child, maxDepth, current + 1);
			}
		}
	}
}
