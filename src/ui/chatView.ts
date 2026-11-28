import {
	ItemView,
	Keymap,
	MarkdownRenderer,
	Notice,
	setIcon,
	type WorkspaceLeaf,
} from 'obsidian';
import { formatMessage, getRetrievalModeLabel, t } from '../i18n';
import { formatLlmError, isAbortError } from '../llm/streaming';
import type {
	AssembledContext,
	GraphNode,
	LlmProviderId,
	PersistedChatTurn,
	PluginSettings,
	RetrievalMode,
} from '../types';
import { renderContextChipsBar } from './contextChips';

export const VIEW_TYPE_LORE_CHAT = 'lore-engine-chat-view';

const RETRIEVAL_MODES: readonly RetrievalMode[] = [
	'AUTO',
	'PLOT_DEEP',
	'PLOT_LIGHT',
	'MECHANICS',
	'CUSTOM',
];

const QUICK_RERUN_MODES: readonly Exclude<
	RetrievalMode,
	'AUTO' | 'CUSTOM'
>[] = ['PLOT_LIGHT', 'PLOT_DEEP', 'MECHANICS'];

const PROVIDER_SHORT_LABELS: Record<LlmProviderId, string> = {
	ollama: 'Ollama',
	openai: 'OpenAI',
	anthropic: 'Anthropic',
	gemini: 'Gemini',
};

export interface ChatTurnResult {
	assembled: AssembledContext;
	assistantText: string;
	userLlmContent: string;
	deliveredNoteSignatures?: Record<string, string>;
	deliveredEventSignatures?: Record<string, string>;
	usage?: { input?: number; output?: number };
	estimatedInputTokens: number;
	estimatedOutputTokens: number;
}

export interface LoreChatViewHost {
	getSettings(): PluginSettings;
	getDirtyCount(): number;
	getNodes(): GraphNode[];
	getActivePoolIds(): string[];
	getCustomNodeIds(): string[];
	getSavedChatHistory(): PersistedChatTurn[];
	removePoolEntity(nodeId: string): void;
	removeCustomNode(nodeId: string): void;
	clearChatSession(): void;
	openCustomContextPicker(): void;
	openContextInspectorModal(): void;
	runSync(forceFull: boolean): Promise<void>;
	ensureCloudConsentIfNeeded(provider?: LlmProviderId): Promise<boolean>;
	trackAbortController(controller: AbortController): () => void;
	sendChatTurn(params: {
		query: string;
		mode: RetrievalMode;
		history: PersistedChatTurn[];
		signal: AbortSignal;
		onContextReady: (assembled: AssembledContext) => void;
		onToken: (token: string) => void;
	}): Promise<ChatTurnResult>;
	saveChatHistory(history: PersistedChatTurn[]): void;
}

/**
 * Right-sidebar chat ItemView featuring LRU entity chips, streaming replies,
 * Markdown post-rendering with wikilink navigation, and mode switching.
 */
export class LoreChatView extends ItemView {
	private readonly host: LoreChatViewHost;

	private selectedMode: RetrievalMode = 'AUTO';
	private chatHistory: PersistedChatTurn[] = [];
	private isStreaming = false;
	private abortController: AbortController | null = null;

	private providerBadgeEl: HTMLElement | null = null;
	private syncBtnEl: HTMLButtonElement | null = null;
	private modeSelectEl: HTMLSelectElement | null = null;
	private chipsBarEl: HTMLElement | null = null;
	private emptyWarningEl: HTMLElement | null = null;
	private messagesEl: HTMLElement | null = null;
	private inputEl: HTMLTextAreaElement | null = null;
	private sendBtnEl: HTMLButtonElement | null = null;
	private stopBtnEl: HTMLButtonElement | null = null;

	constructor(leaf: WorkspaceLeaf, host: LoreChatViewHost) {
		super(leaf);
		this.host = host;
	}

	getViewType(): string {
		return VIEW_TYPE_LORE_CHAT;
	}

	getDisplayText(): string {
		return t(this.host.getSettings().uiLanguage, 'chatViewTitle');
	}

	getIcon(): string {
		return 'message-square';
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass('lore-chat-container');

		const lang = this.host.getSettings().uiLanguage;
		this.chatHistory = [...this.host.getSavedChatHistory()];

		// 1. Header toolbar
		const headerEl = root.createDiv({ cls: 'lore-chat-header' });
		const topRow = headerEl.createDiv({ cls: 'lore-chat-toolbar-row' });

		this.providerBadgeEl = topRow.createSpan({ cls: 'lore-badge' });

		this.syncBtnEl = topRow.createEl('button', {
			type: 'button',
			text: t(lang, 'chatSyncBtn'),
		});
		this.syncBtnEl.addEventListener('click', () => {
			void this.host.runSync(false);
		});

		const controlsRow = headerEl.createDiv({ cls: 'lore-chat-toolbar-row' });
		this.modeSelectEl = controlsRow.createEl('select', {
			cls: 'dropdown lore-chat-mode-select',
		});
		for (const mode of RETRIEVAL_MODES) {
			this.modeSelectEl.createEl('option', {
				value: mode,
				text: getRetrievalModeLabel(lang, mode),
			});
		}
		this.modeSelectEl.value = this.selectedMode;
		this.modeSelectEl.addEventListener('change', () => {
			this.selectedMode = this.modeSelectEl!.value as RetrievalMode;
			this.refreshChips();
		});

		const inspectorBtn = controlsRow.createEl('button', {
			type: 'button',
			text: t(lang, 'chatInspectorBtn'),
		});
		inspectorBtn.addEventListener('click', () => {
			this.host.openContextInspectorModal();
		});

		const clearBtn = controlsRow.createEl('button', {
			type: 'button',
			text: t(lang, 'chatClearBtn'),
		});
		clearBtn.addEventListener('click', () => {
			if (this.isStreaming) {
				this.abortController?.abort();
			}
			this.chatHistory = [];
			this.host.clearChatSession();
			this.messagesEl?.empty();
			this.refreshChips();
			new Notice(
				t(this.host.getSettings().uiLanguage, 'chatHistoryClearedNotice'),
			);
		});

		// 2. Chips bar (LRU entity pool + CUSTOM picker)
		this.chipsBarEl = root.createDiv({ cls: 'lore-chat-chips-bar' });

		// 3. Empty/unsynced graph warning
		this.emptyWarningEl = root.createDiv({
			cls: 'lore-chat-empty-warning',
		});

		// 4. Messages feed with delegated internal wikilink navigation
		this.messagesEl = root.createDiv({ cls: 'lore-chat-messages' });
		this.registerDomEvent(this.messagesEl, 'click', (evt: MouseEvent) => {
			const targetEl = evt.target as HTMLElement | null;
			const linkEl = targetEl?.closest('a.internal-link');
			if (!linkEl) {
				return;
			}
			evt.preventDefault();
			const linkTarget =
				linkEl.getAttribute('data-href') ??
				linkEl.getAttribute('href') ??
				linkEl.textContent?.trim() ??
				'';
			if (linkTarget) {
				void this.app.workspace.openLinkText(
					linkTarget,
					'',
					Keymap.isModEvent(evt),
				);
			}
		});

		// Render persisted chat turns if present
		for (const turn of this.chatHistory) {
			if (turn.role === 'user') {
				this.appendUserBubble(turn.content);
			} else {
				const bodyEl = this.appendAssistantContainer().bodyEl;
				await MarkdownRenderer.render(
					this.app,
					turn.content,
					bodyEl,
					'',
					this,
				);
			}
		}

		// 5. Composer footer with auto-expanding input
		const composerEl = root.createDiv({ cls: 'lore-chat-composer' });
		this.inputEl = composerEl.createEl('textarea', {
			cls: 'lore-textarea lore-chat-input',
			attr: {
				rows: '2',
				placeholder: t(lang, 'chatPlaceholder'),
			},
		});
		this.inputEl.addEventListener('input', () => {
			this.autoResizeInput();
		});
		this.inputEl.addEventListener('keydown', (evt: KeyboardEvent) => {
			if (evt.key === 'Enter' && !evt.shiftKey) {
				evt.preventDefault();
				void this.submitCurrentInput();
			}
		});
		this.autoResizeInput();

		const actionsEl = composerEl.createDiv({ cls: 'lore-chat-actions' });
		this.stopBtnEl = actionsEl.createEl('button', {
			type: 'button',
			text: t(lang, 'chatStopBtn'),
		});
		this.stopBtnEl.disabled = true;
		this.stopBtnEl.addEventListener('click', () => {
			this.abortController?.abort();
		});

		this.sendBtnEl = actionsEl.createEl('button', {
			type: 'button',
			cls: 'mod-cta',
			text: t(lang, 'chatSendBtn'),
		});
		this.sendBtnEl.addEventListener('click', () => {
			void this.submitCurrentInput();
		});

		this.refreshUiState();
		this.scrollToBottom();
	}

	refreshUiState(): void {
		const settings = this.host.getSettings();
		const lang = settings.uiLanguage;

		if (this.providerBadgeEl) {
			if (settings.llmProvider === 'ollama') {
				this.providerBadgeEl.setText(t(lang, 'chatLocalIndicator'));
				this.providerBadgeEl.addClass('lore-badge-success');
				this.providerBadgeEl.removeClass('lore-badge-warning');
			} else {
				this.providerBadgeEl.setText(
					formatMessage(t(lang, 'chatCloudIndicator'), {
						provider: PROVIDER_SHORT_LABELS[settings.llmProvider],
					}),
				);
				this.providerBadgeEl.addClass('lore-badge-warning');
				this.providerBadgeEl.removeClass('lore-badge-success');
			}
		}

		if (this.syncBtnEl) {
			const dirty = this.host.getDirtyCount();
			const baseLabel = t(lang, 'chatSyncBtn');
			this.syncBtnEl.setText(
				dirty > 0 ? `${baseLabel} (${dirty})` : baseLabel,
			);
		}

		this.renderEmptyGraphWarning();
		this.refreshChips();
	}

	private renderEmptyGraphWarning(): void {
		if (!this.emptyWarningEl) {
			return;
		}
		this.emptyWarningEl.empty();

		if (this.host.getNodes().length > 0) {
			this.emptyWarningEl.hide();
			return;
		}

		const lang = this.host.getSettings().uiLanguage;
		this.emptyWarningEl.show();
		this.emptyWarningEl.createDiv({
			cls: 'setting-item-description',
			text: t(lang, 'chatEmptyGraphWarning'),
		});
		const syncNowBtn = this.emptyWarningEl.createEl('button', {
			type: 'button',
			text: t(lang, 'chatSyncNowBtn'),
		});
		syncNowBtn.addEventListener('click', () => {
			void this.host.runSync(false);
		});
	}

	refreshChips(): void {
		if (!this.chipsBarEl) {
			return;
		}
		const settings = this.host.getSettings();
		const nodesById = new Map(
			this.host.getNodes().map((node) => [node.id, node]),
		);

		renderContextChipsBar({
			containerEl: this.chipsBarEl,
			lang: settings.uiLanguage,
			mode: this.selectedMode,
			activePoolIds: this.host.getActivePoolIds(),
			customNodeIds: this.host.getCustomNodeIds(),
			nodesById,
			onOpenNote: (nodeId) => {
				void this.app.workspace.openLinkText(nodeId, '', false);
			},
			onRemovePoolEntity: (nodeId) => {
				this.host.removePoolEntity(nodeId);
				this.refreshChips();
			},
			onRemoveCustomNode: (nodeId) => {
				this.host.removeCustomNode(nodeId);
				this.refreshChips();
			},
			onOpenCustomPicker: () => {
				this.host.openCustomContextPicker();
			},
		});
	}

	private autoResizeInput(): void {
		if (!this.inputEl) {
			return;
		}
		this.inputEl.setCssProps({ '--lore-chat-input-height': 'auto' });
		const targetHeight = Math.min(220, Math.max(48, this.inputEl.scrollHeight));
		this.inputEl.setCssProps({
			'--lore-chat-input-height': `${targetHeight}px`,
		});
	}

	private setStreamingState(active: boolean): void {
		this.isStreaming = active;
		if (this.sendBtnEl) {
			this.sendBtnEl.disabled = active;
		}
		if (this.inputEl) {
			this.inputEl.disabled = active;
		}
		if (this.modeSelectEl) {
			this.modeSelectEl.disabled = active;
		}
		if (this.stopBtnEl) {
			this.stopBtnEl.disabled = !active;
		}
	}

	private scrollToBottom(): void {
		if (this.messagesEl) {
			this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
		}
	}

	private appendUserBubble(text: string): void {
		if (!this.messagesEl) {
			return;
		}
		const msgEl = this.messagesEl.createDiv({
			cls: 'lore-chat-msg lore-chat-msg-user',
		});
		msgEl.createDiv({ cls: 'lore-chat-msg-body', text });
	}

	private appendAssistantContainer(): {
		msgEl: HTMLElement;
		bodyEl: HTMLElement;
		footerEl: HTMLElement;
	} {
		const msgEl = this.messagesEl!.createDiv({
			cls: 'lore-chat-msg lore-chat-msg-assistant',
		});
		const bodyEl = msgEl.createDiv({
			cls: 'lore-chat-msg-body lore-chat-streaming-text',
		});
		const footerEl = msgEl.createDiv({ cls: 'lore-chat-msg-footer' });
		return { msgEl, bodyEl, footerEl };
	}

	private async submitCurrentInput(): Promise<void> {
		if (!this.inputEl || this.isStreaming) {
			return;
		}
		const query = this.inputEl.value.trim();
		if (!query) {
			return;
		}
		await this.executeQuery(query, this.selectedMode, true);
	}

	private async executeQuery(
		query: string,
		requestedMode: RetrievalMode,
		clearInputOnStart: boolean,
	): Promise<void> {
		if (this.isStreaming) {
			return;
		}

		const settings = this.host.getSettings();
		const lang = settings.uiLanguage;

		if (
			requestedMode === 'CUSTOM' &&
			this.host.getCustomNodeIds().length === 0
		) {
			new Notice(t(lang, 'customModalEmptyPrompt'));
			this.host.openCustomContextPicker();
			return;
		}

		if (
			this.host.getNodes().length === 0 &&
			requestedMode !== 'MECHANICS' &&
			requestedMode !== 'CUSTOM'
		) {
			new Notice(t(lang, 'chatEmptyGraphWarning'));
		}

		const consentOk = await this.host.ensureCloudConsentIfNeeded(
			settings.llmProvider,
		);
		if (!consentOk) {
			new Notice(t(lang, 'llmErrorCloudConsent'));
			return;
		}

		if (clearInputOnStart && this.inputEl) {
			this.inputEl.value = '';
			this.autoResizeInput();
		}

		this.appendUserBubble(query);
		const { bodyEl, footerEl } = this.appendAssistantContainer();
		this.scrollToBottom();

		const controller = new AbortController();
		this.abortController = controller;
		const untrack = this.host.trackAbortController(controller);

		let accumulated = '';
		this.setStreamingState(true);

		try {
			const turnResult = await this.host.sendChatTurn({
				query,
				mode: requestedMode,
				history: this.chatHistory,
				signal: controller.signal,
				onContextReady: () => {
					this.refreshChips();
				},
				onToken: (token) => {
					accumulated += token;
					// Plain text during active stream; full Markdown rendered once complete
					bodyEl.setText(accumulated);
					this.scrollToBottom();
				},
			});

			if (controller.signal.aborted) {
				bodyEl.removeClass('lore-chat-streaming-text');
				footerEl.createSpan({
					cls: 'setting-item-description',
					text: t(lang, 'chatAbortedStatus'),
				});
				return;
			}

			bodyEl.empty();
			bodyEl.removeClass('lore-chat-streaming-text');
			await MarkdownRenderer.render(
				this.app,
				turnResult.assistantText,
				bodyEl,
				'',
				this,
			);

			// Commit successful pair to history & persist (keep exact LLM payload for KV-cache prefix reuse)
			this.chatHistory.push({
				role: 'user',
				content: query,
				llmContent: turnResult.userLlmContent,
				deliveredNoteSignatures: turnResult.deliveredNoteSignatures,
				deliveredEventSignatures: turnResult.deliveredEventSignatures,
			});
			this.chatHistory.push({
				role: 'assistant',
				content: turnResult.assistantText,
			});
			this.host.saveChatHistory(this.chatHistory);

			this.renderMessageFooter(
				footerEl,
				query,
				requestedMode,
				turnResult,
			);
			this.scrollToBottom();
		} catch (error) {
			bodyEl.removeClass('lore-chat-streaming-text');
			if (isAbortError(error) || controller.signal.aborted) {
				footerEl.createSpan({
					cls: 'setting-item-description',
					text: t(lang, 'chatAbortedStatus'),
				});
			} else {
				const formatted = formatLlmError(
					error,
					lang,
					settings.llmProvider,
					{
						model: settings.modelName,
						ollamaUrl: settings.ollamaUrl,
					},
				);
				footerEl.createDiv({
					cls: 'lore-ping-error',
					text: formatted,
				});
			}
			this.scrollToBottom();
		} finally {
			untrack();
			if (this.abortController === controller) {
				this.abortController = null;
			}
			this.setStreamingState(false);
		}
	}

	private renderMessageFooter(
		footerEl: HTMLElement,
		query: string,
		requestedMode: RetrievalMode,
		turnResult: ChatTurnResult,
	): void {
		const settings = this.host.getSettings();
		const lang = settings.uiLanguage;
		const { assembled, assistantText } = turnResult;
		footerEl.empty();

		const metaRow = footerEl.createDiv({ cls: 'lore-chat-meta-row' });

		const copyBtn = metaRow.createEl('button', {
			type: 'button',
			cls: 'lore-chat-copy-btn',
		});
		setIcon(copyBtn, 'copy');
		copyBtn.setAttribute('aria-label', t(lang, 'chatCopyBtn'));
		copyBtn.setAttribute('title', t(lang, 'chatCopyBtn'));
		copyBtn.addEventListener('click', () => {
			void navigator.clipboard.writeText(assistantText).then(() => {
				new Notice(t(lang, 'chatCopiedNotice'));
			});
		});

		const inputTokensText =
			turnResult.usage?.input !== undefined
				? String(turnResult.usage.input)
				: `~${turnResult.estimatedInputTokens}`;
		const outputTokensText =
			turnResult.usage?.output !== undefined
				? String(turnResult.usage.output)
				: `~${turnResult.estimatedOutputTokens}`;

		metaRow.createSpan({
			cls: 'setting-item-description',
			text: formatMessage(t(lang, 'chatMessageMeta'), {
				mode: getRetrievalModeLabel(lang, assembled.trace.resolvedMode),
				input: inputTokensText,
				output: outputTokensText,
			}),
		});

		if (
			requestedMode === 'AUTO' &&
			this.modeSelectEl
		) {
			const switchRow = footerEl.createDiv({
				cls: 'lore-chat-rerun-row',
			});
			switchRow.createSpan({
				cls: 'lore-badge',
				text: formatMessage(t(lang, 'chatAutoResolvedLabel'), {
					mode: getRetrievalModeLabel(
						lang,
						assembled.trace.resolvedMode,
					),
				}),
			});
			switchRow.createSpan({
				cls: 'setting-item-description',
				text: t(lang, 'chatRerunInModeLabel'),
			});
			for (const altMode of QUICK_RERUN_MODES) {
				if (altMode === assembled.trace.resolvedMode) {
					continue;
				}
				const switchBtn = switchRow.createEl('button', {
					type: 'button',
					text: getRetrievalModeLabel(lang, altMode),
				});
				switchBtn.addEventListener('click', () => {
					if (this.modeSelectEl) {
						this.selectedMode = altMode;
						this.modeSelectEl.value = altMode;
					}
					void this.executeQuery(query, altMode, false);
				});
			}
		}
	}

	async onClose(): Promise<void> {
		this.abortController?.abort();
		this.abortController = null;
		this.contentEl.empty();
	}
}
