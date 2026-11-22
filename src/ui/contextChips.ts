import { t } from '../i18n';
import type { GraphNode, RetrievalMode, UiLanguage } from '../types';

export interface ContextChipsRenderParams {
	containerEl: HTMLElement;
	lang: UiLanguage;
	mode: RetrievalMode;
	activePoolIds: readonly string[];
	customNodeIds: readonly string[];
	nodesById: ReadonlyMap<string, GraphNode>;
	onOpenNote: (nodeId: string) => void;
	onRemovePoolEntity: (nodeId: string) => void;
	onRemoveCustomNode: (nodeId: string) => void;
	onOpenCustomPicker: () => void;
}

function appendNoteChip(params: {
	listEl: HTMLElement;
	nodeId: string;
	nodesById: ReadonlyMap<string, GraphNode>;
	onOpenNote: (nodeId: string) => void;
	onRemove: (nodeId: string) => void;
}): void {
	const node = params.nodesById.get(params.nodeId);
	const title =
		node?.title ??
		params.nodeId.split('/').pop()?.replace(/\.md$/i, '') ??
		params.nodeId;

	const chipEl = params.listEl.createSpan({ cls: 'lore-badge lore-chip' });
	const linkBtn = chipEl.createEl('button', {
		type: 'button',
		cls: 'lore-chip-link',
		text: title,
	});
	linkBtn.addEventListener('click', () => {
		params.onOpenNote(params.nodeId);
	});

	const removeBtn = chipEl.createEl('button', {
		type: 'button',
		cls: 'lore-chip-remove',
		text: '✕',
	});
	removeBtn.setAttribute('aria-label', title);
	removeBtn.addEventListener('click', () => {
		params.onRemove(params.nodeId);
	});
}

/**
 * Renders the LRU active entity pool chips and manual pinned notes controls
 * across all retrieval modes. Note titles are shown directly without `[[...]]`.
 */
export function renderContextChipsBar(params: ContextChipsRenderParams): void {
	const { containerEl, lang } = params;
	containerEl.empty();

	if (params.mode !== 'CUSTOM' && params.mode !== 'MECHANICS') {
		const poolRow = containerEl.createDiv({ cls: 'lore-chips-row' });
		poolRow.createSpan({
			cls: 'setting-item-description lore-chips-label',
			text: t(lang, 'chatActivePoolLabel'),
		});

		if (params.activePoolIds.length === 0) {
			poolRow.createSpan({
				cls: 'setting-item-description',
				text: t(lang, 'chatActivePoolEmpty'),
			});
		} else {
			const poolList = poolRow.createDiv({ cls: 'lore-chip-list' });
			for (const nodeId of params.activePoolIds) {
				appendNoteChip({
					listEl: poolList,
					nodeId,
					nodesById: params.nodesById,
					onOpenNote: params.onOpenNote,
					onRemove: params.onRemovePoolEntity,
				});
			}
		}
	}

	const manualRow = containerEl.createDiv({ cls: 'lore-chips-row' });
	manualRow.createSpan({
		cls: 'setting-item-description lore-chips-label',
		text: t(lang, 'chatManualContextLabel'),
	});

	const pickBtn = manualRow.createEl('button', {
		type: 'button',
		cls: 'lore-chips-add-btn',
		text: t(lang, 'chatAddNotesBtn'),
	});
	pickBtn.addEventListener('click', () => {
		params.onOpenCustomPicker();
	});

	if (params.customNodeIds.length > 0) {
		const manualList = manualRow.createDiv({ cls: 'lore-chip-list' });
		for (const nodeId of params.customNodeIds) {
			appendNoteChip({
				listEl: manualList,
				nodeId,
				nodesById: params.nodesById,
				onOpenNote: params.onOpenNote,
				onRemove: params.onRemoveCustomNode,
			});
		}
	}
}
