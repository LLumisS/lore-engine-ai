import { MarkdownView, Modal, Setting, type App } from 'obsidian';
import { formatMessage, t } from '../i18n';
import type { EntityType, GraphNode, UiLanguage } from '../types';

const ENTITY_CLASS_OPTIONS: readonly EntityType[] = [
	'NPC',
	'LOCATION',
	'FACTION',
	'QUEST',
	'ITEM',
	'MONSTER',
	'LORE',
	'SESSION_LOG',
	'META',
	'UNTYPED',
];

const ALL_CLASSES_VALUE = '__ALL__';

export interface CustomContextModalOptions {
	app: App;
	lang: UiLanguage;
	nodes: GraphNode[];
	initialSelectedIds: string[];
	contextWindowTokens: number;
	onConfirm: (selectedIds: string[]) => void;
}

function getFolderPath(nodeId: string): string {
	const idx = nodeId.lastIndexOf('/');
	return idx === -1 ? '/' : nodeId.slice(0, idx);
}

/**
 * Modal for selecting arbitrary vault folders and notes in CUSTOM retrieval mode,
 * filtering out ignored notes and warning against the model's context window limit.
 */
export class CustomContextModal extends Modal {
	private readonly lang: UiLanguage;
	private readonly nodes: GraphNode[];
	private readonly contextWindowTokens: number;
	private readonly onConfirm: (selectedIds: string[]) => void;

	private selectedIds: Set<string>;
	private searchQuery = '';
	private selectedClass: string = ALL_CLASSES_VALUE;
	private listEl: HTMLElement | null = null;
	private statsEl: HTMLElement | null = null;
	private applyBtnEl: HTMLButtonElement | null = null;

	constructor(options: CustomContextModalOptions) {
		super(options.app);
		this.lang = options.lang;
		// Hide ai_ignore notes (`.loreignore` notes are already omitted from GraphIndex)
		this.nodes = options.nodes
			.filter((n) => n.metadata?.ai_ignore !== true)
			.sort((a, b) => a.id.localeCompare(b.id));
		const validSet = new Set(this.nodes.map((n) => n.id));
		this.selectedIds = new Set(
			options.initialSelectedIds.filter((id) => validSet.has(id)),
		);
		this.contextWindowTokens = Math.max(2000, options.contextWindowTokens);
		this.onConfirm = options.onConfirm;
	}

	onOpen(): void {
		this.modalEl.addClass('lore-modal-wide');
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('lore-modal');

		new Setting(contentEl)
			.setName(t(this.lang, 'customModalTitle'))
			.setHeading();

		const controls = new Setting(contentEl);
		controls
			.addDropdown((dropdown) => {
				dropdown.addOption(
					ALL_CLASSES_VALUE,
					t(this.lang, 'customModalAllClassesOption'),
				);
				for (const entityType of ENTITY_CLASS_OPTIONS) {
					dropdown.addOption(entityType, entityType);
				}
				dropdown.setValue(this.selectedClass).onChange((value) => {
					this.selectedClass = value;
					this.renderList();
				});
			})
			.addText((text) => {
				text.inputEl.addClass('lore-input-wide');
				text.setPlaceholder(
					t(this.lang, 'customModalSearchPlaceholder'),
				)
					.setValue(this.searchQuery)
					.onChange((value) => {
						this.searchQuery = value.trim().toLowerCase();
						this.renderList();
					});
			})
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'customModalSelectAllBtn')).onClick(
					() => {
						const validIds = new Set(this.nodes.map((n) => n.id));
						const mainLeaves =
							this.app.workspace.getLeavesOfType('markdown');
						let addedFromMain = 0;

						for (const leaf of mainLeaves) {
							if (
								leaf.getRoot() ===
									this.app.workspace.rootSplit &&
								leaf.view instanceof MarkdownView &&
								leaf.view.file &&
								validIds.has(leaf.view.file.path)
							) {
								this.selectedIds.add(leaf.view.file.path);
								addedFromMain += 1;
							}
						}

						if (addedFromMain === 0) {
							const activeFile =
								this.app.workspace.getActiveFile();
							if (activeFile && validIds.has(activeFile.path)) {
								this.selectedIds.add(activeFile.path);
							}
						}

						this.renderList();
						this.renderStats();
					},
				);
			})
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'customModalClearBtn')).onClick(
					() => {
						this.selectedIds.clear();
						this.renderList();
						this.renderStats();
					},
				);
			});

		this.statsEl = contentEl.createDiv({ cls: 'lore-custom-stats' });
		this.listEl = contentEl.createDiv({ cls: 'lore-folder-tree lore-custom-list' });

		new Setting(contentEl)
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'onboardingCancelButton')).onClick(
					() => {
						this.close();
					},
				);
			})
			.addButton((btn) => {
				this.applyBtnEl = btn.buttonEl;
				btn.setButtonText(
					formatMessage(t(this.lang, 'customModalApplyBtn'), {
						count: this.selectedIds.size,
					}),
				)
					.setCta()
					.onClick(() => {
						const sorted = Array.from(this.selectedIds).sort(
							(a, b) => a.localeCompare(b),
						);
						this.onConfirm(sorted);
						this.close();
					});
			});

		this.renderList();
		this.renderStats();
	}

	private getFilteredNodes(): GraphNode[] {
		return this.nodes.filter((n) => {
			if (
				this.selectedClass !== ALL_CLASSES_VALUE &&
				n.type !== this.selectedClass
			) {
				return false;
			}
			if (!this.searchQuery) {
				return true;
			}
			return (
				n.id.toLowerCase().includes(this.searchQuery) ||
				n.title.toLowerCase().includes(this.searchQuery) ||
				n.type.toLowerCase().includes(this.searchQuery)
			);
		});
	}

	private renderStats(): void {
		if (!this.statsEl) {
			return;
		}
		this.statsEl.empty();

		let totalTokens = 0;
		for (const node of this.nodes) {
			if (this.selectedIds.has(node.id)) {
				totalTokens += node.tokenCount;
			}
		}

		this.statsEl.createDiv({
			cls: 'setting-item-description',
			text: formatMessage(t(this.lang, 'customModalStatsLine'), {
				count: this.selectedIds.size,
				tokens: totalTokens,
				limit: this.contextWindowTokens,
			}),
		});

		const warnThreshold = Math.floor(this.contextWindowTokens * 0.85);
		if (totalTokens > warnThreshold) {
			this.statsEl.createDiv({
				cls: 'lore-ping-error lore-privacy-note',
				text: formatMessage(t(this.lang, 'customModalWindowWarning'), {
					tokens: totalTokens,
					limit: this.contextWindowTokens,
				}),
			});
		}

		if (this.applyBtnEl) {
			this.applyBtnEl.setText(
				formatMessage(t(this.lang, 'customModalApplyBtn'), {
					count: this.selectedIds.size,
				}),
			);
		}
	}

	private renderList(): void {
		if (!this.listEl) {
			return;
		}
		const container = this.listEl;
		container.empty();

		const filtered = this.getFilteredNodes();
		const byFolder = new Map<string, GraphNode[]>();
		for (const node of filtered) {
			const folder = getFolderPath(node.id);
			const list = byFolder.get(folder) ?? [];
			list.push(node);
			byFolder.set(folder, list);
		}

		const folders = Array.from(byFolder.keys()).sort((a, b) =>
			a.localeCompare(b),
		);

		for (const folder of folders) {
			const folderNodes = byFolder.get(folder) ?? [];
			const folderHeader = container.createDiv({
				cls: 'lore-custom-folder-row',
			});

			const allSelected = folderNodes.every((n) =>
				this.selectedIds.has(n.id),
			);
			const folderLabel = folderHeader.createEl('label', {
				cls: 'lore-custom-check-label',
			});
			const folderCheck = folderLabel.createEl('input', {
				type: 'checkbox',
			});
			folderCheck.checked = allSelected && folderNodes.length > 0;
			folderCheck.addEventListener('change', () => {
				for (const node of folderNodes) {
					if (folderCheck.checked) {
						this.selectedIds.add(node.id);
					} else {
						this.selectedIds.delete(node.id);
					}
				}
				this.renderList();
				this.renderStats();
			});
			folderLabel.createEl('strong', { text: folder });

			for (const node of folderNodes) {
				const noteRow = container.createDiv({
					cls: 'lore-custom-note-row',
				});
				const noteLabel = noteRow.createEl('label', {
					cls: 'lore-custom-check-label',
				});
				const noteCheck = noteLabel.createEl('input', {
					type: 'checkbox',
				});
				noteCheck.checked = this.selectedIds.has(node.id);
				noteCheck.addEventListener('change', () => {
					if (noteCheck.checked) {
						this.selectedIds.add(node.id);
					} else {
						this.selectedIds.delete(node.id);
					}
					this.renderList();
					this.renderStats();
				});
				noteLabel.createSpan({
					text: `${node.title} [${node.type}] · ~${node.tokenCount} tok`,
				});
			}
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
