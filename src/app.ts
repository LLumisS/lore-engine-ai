import { Notice, TFile, type Plugin } from 'obsidian';
import {
	assembleContext,
	collectDeliveredContextFromHistory,
} from './core/contextAssembler';
import {
	detectEntityMentionsInText,
	matchEntityName,
} from './core/entityMatcher';
import { EntityPool, trimChatHistory } from './core/entityPool';
import { calibrateTokenizer, estimateTokens } from './core/tokenizer';
import {
	GraphStatsModal,
	OnboardingWizardModal,
} from './config/onboardingWizard';
import {
	CloudConsentModal,
	LoreEngineSettingTab,
	PingLlmModal,
	PROVIDER_LABELS,
	type LoreEnginePluginHost,
} from './config/settingsTab';
import {
	determineSessionId,
	EventManager,
	type PersistedEntityStateOverride,
} from './engine/eventManager';
import { GraphIndex } from './engine/graphIndex';
import { GraphStorage } from './engine/storage';
import {
	appendRetrievalTraceLog,
	loadMechanicsRulesText,
} from './engine/traceLogger';
import { isPathInSessionFolder } from './engine/vaultParser';
import { VectorIndex } from './engine/vectorIndex';
import { formatMessage, t } from './i18n';
import { createEmbeddingProvider, createLlmProvider } from './llm/llmProvider';
import {
	formatUserMessageWithContext,
	getChatLoreSystemPrompt,
} from './llm/prompts';
import type {
	AssembledContext,
	LlmProviderId,
	PersistedChatTurn,
	PluginSettings,
	RetrievalMode,
	SessionEvent,
	StatusType,
} from './types';
import {
	LoreChatView,
	VIEW_TYPE_LORE_CHAT,
	type ChatTurnResult,
	type LoreChatViewHost,
} from './ui/chatView';
import { ContextInspectorModal } from './ui/contextInspector';
import { CustomContextModal } from './ui/customContextModal';
import {
	AnchorSearchModal,
	NoteMetadataModal,
	SessionEventPreviewModal,
} from './ui/eventModal';

const SESSION_PERSIST_DEBOUNCE_MS = 600;
const VECTOR_FALLBACK_TIMEOUT_MS = 2500;
const VECTOR_MENTION_THRESHOLD = 0.85;

export interface PluginBridge extends Plugin, LoreEnginePluginHost {
	settings: PluginSettings;
	saveSettings(): Promise<void>;
}

/**
 * Composition root assembling LoreEngine AI services, event listeners,
 * sync orchestration, and modals. Keeps `src/main.ts` strictly lifecycle-only.
 */
export class LoreEngineApp implements LoreChatViewHost {
	private readonly plugin: PluginBridge;
	private readonly pluginDir: string;
	private readonly storage: GraphStorage;
	private readonly graphIndex: GraphIndex;
	private readonly vectorIndex: VectorIndex;
	private readonly eventManager: EventManager;
	private readonly entityPool: EntityPool;

	private statusBarEl: HTMLElement | null = null;
	private unsubscribeDirty: (() => void) | null = null;
	private activeAbortControllers = new Set<AbortController>();
	private pendingSelfMetadataUpdates = new Set<string>();
	private lastAssembledContext: AssembledContext | null = null;
	private lastCachedInHistoryTitles: string[] = [];
	private persistTimerId: number | null = null;

	constructor(plugin: PluginBridge) {
		this.plugin = plugin;
		const app = plugin.app;
		this.pluginDir =
			plugin.manifest.dir ??
			`${app.vault.configDir}/plugins/${plugin.manifest.id}`;

		this.storage = new GraphStorage(app.vault.getName());
		this.eventManager = new EventManager(app, this.pluginDir);
		this.graphIndex = new GraphIndex(
			app,
			this.storage,
			() => this.plugin.settings,
			() => this.eventManager.getEntityStateOverrides(),
		);
		this.vectorIndex = new VectorIndex(this.storage);
		this.entityPool = new EntityPool(
			plugin.settings.entityPoolSize,
			plugin.settings.entityPoolSnapshot,
		);
	}

	initialize(): void {
		const app = this.plugin.app;
		const lang = this.plugin.settings.uiLanguage;

		this.plugin.registerView(
			VIEW_TYPE_LORE_CHAT,
			(leaf) => new LoreChatView(leaf, this),
		);

		this.statusBarEl = this.plugin.addStatusBarItem();
		this.statusBarEl.addClass('lore-status-bar-item');
		this.statusBarEl.setAttribute(
			'aria-label',
			t(lang, 'statusBarTooltip'),
		);
		this.plugin.registerDomEvent(this.statusBarEl, 'click', () => {
			void this.runSync(false);
		});

		this.unsubscribeDirty = this.graphIndex.onDirtyChange((count) => {
			this.updateStatusBar(count);
			this.refreshChatViews();
		});
		this.updateStatusBar(0);

		this.plugin.addRibbonIcon(
			'dice',
			t(lang, 'commandOpenChatName'),
			() => {
				void this.toggleChatView();
			},
		);

		this.plugin.addSettingTab(
			new LoreEngineSettingTab(app, this.plugin),
		);

		app.workspace.onLayoutReady(() => {
			void this.onWorkspaceReady();
		});
	}

	private async onWorkspaceReady(): Promise<void> {
		const app = this.plugin.app;
		await this.graphIndex.initialize();
		await this.vectorIndex.initialize();

		const eventsInit = await this.eventManager.initialize();
		if (eventsInit.corruptedBackupCreated) {
			new Notice(
				t(this.plugin.settings.uiLanguage, 'eventsCorruptedBackupNotice'),
			);
		}
		this.refreshChatViews();

		this.plugin.registerEvent(
			app.metadataCache.on('changed', (file) => {
				if (this.pendingSelfMetadataUpdates.delete(file.path)) {
					void this.graphIndex.refreshSingleFile(file);
					return;
				}
				void this.graphIndex.checkFileDirtyOnMetadataChange(file);
			}),
		);
		this.plugin.registerEvent(
			app.vault.on('create', (file) => {
				this.graphIndex.handleFileCreate(file);
			}),
		);
		this.plugin.registerEvent(
			app.vault.on('delete', (file) => {
				this.graphIndex.handleFileDelete(file);
				void this.eventManager.handleNoteDelete(file.path);
				const validIds = new Set(
					this.graphIndex.getNodes().map((n) => n.id),
				);
				validIds.delete(file.path);
				let sessionChanged = this.entityPool.pruneDeletedNodes(validIds);
				if (this.plugin.settings.customSelectedNodeIds.includes(file.path)) {
					this.plugin.settings.customSelectedNodeIds =
						this.plugin.settings.customSelectedNodeIds.filter(
							(id) => id !== file.path,
						);
					sessionChanged = true;
				}
				if (sessionChanged) {
					this.scheduleSaveSessionState();
				}
				this.refreshChatViews();
			}),
		);
		this.plugin.registerEvent(
			app.vault.on('rename', (file, oldPath) => {
				this.graphIndex.handleFileRename(file, oldPath);
				void this.eventManager.handleNoteRename(oldPath, file.path);
				let sessionChanged = this.entityPool.renameNode(
					oldPath,
					file.path,
				);
				if (this.plugin.settings.customSelectedNodeIds.includes(oldPath)) {
					this.plugin.settings.customSelectedNodeIds = Array.from(
						new Set(
							this.plugin.settings.customSelectedNodeIds.map((id) =>
								id === oldPath ? file.path : id,
							),
						),
					);
					sessionChanged = true;
				}
				if (sessionChanged) {
					this.scheduleSaveSessionState();
				}
				this.refreshChatViews();
			}),
		);

		this.plugin.registerEvent(
			app.workspace.on('file-menu', (menu, abstractFile) => {
				if (
					!(abstractFile instanceof TFile) ||
					abstractFile.extension !== 'md'
				) {
					return;
				}
				const currentLang = this.plugin.settings.uiLanguage;
				menu.addItem((item) => {
					item.setTitle(t(currentLang, 'fileMenuEditMetadata'))
						.setIcon('tag')
						.onClick(() => {
							this.openNoteMetadataModal(abstractFile);
						});
				});
				if (this.isSessionNote(abstractFile)) {
					menu.addItem((item) => {
						item.setTitle(t(currentLang, 'fileMenuParseSession'))
							.setIcon('list-checks')
							.onClick(() => {
								void this.parseSessionFile(abstractFile);
							});
					});
				}
			}),
		);

		if (!this.plugin.settings.onboardingDone) {
			this.openOnboardingModal();
		}
	}

	trackAbortController(controller: AbortController): () => void {
		this.activeAbortControllers.add(controller);
		return () => {
			this.activeAbortControllers.delete(controller);
		};
	}

	async runSync(forceFull: boolean): Promise<void> {
		const lang = this.plugin.settings.uiLanguage;
		const controller = new AbortController();
		const untrack = this.trackAbortController(controller);

		try {
			const graphResult = await this.graphIndex.sync(forceFull);
			const syncedNodes = this.graphIndex.getNodes();
			const validSyncedIds = new Set(syncedNodes.map((n) => n.id));
			let stateChanged = this.entityPool.pruneDeletedNodes(validSyncedIds);
			const filteredCustom =
				this.plugin.settings.customSelectedNodeIds.filter((id) =>
					validSyncedIds.has(id),
				);
			if (
				filteredCustom.length !==
				this.plugin.settings.customSelectedNodeIds.length
			) {
				this.plugin.settings.customSelectedNodeIds = filteredCustom;
				stateChanged = true;
			}
			if (stateChanged) {
				this.scheduleSaveSessionState();
			}

			const embProvider = createEmbeddingProvider(this.plugin.settings);

			const embResult = await this.vectorIndex.syncEmbeddings({
				nodes: syncedNodes,
				provider: embProvider,
				signal: controller.signal,
				onProgress: (done, total) => {
					if (this.statusBarEl) {
						this.statusBarEl.setText(
							formatMessage(
								t(lang, 'statusBarEmbeddingProgress'),
								{ done, total },
							),
						);
					}
				},
			});

			this.updateStatusBar(this.graphIndex.getDirtyCount());
			this.refreshChatViews();

			if (embResult.error) {
				new Notice(
					formatMessage(t(lang, 'syncEmbeddingsWarningNotice'), {
						error: embResult.error,
					}),
				);
			} else {
				new Notice(
					formatMessage(t(lang, 'syncCompletedWithVectorsNotice'), {
						nodes: graphResult.totalNodes,
						edges: graphResult.totalEdges,
						vectors: embResult.updated,
					}),
				);
			}
		} catch (error) {
			const msg =
				error instanceof Error ? error.message : String(error);
			new Notice(
				formatMessage(t(lang, 'syncErrorNotice'), { error: msg }),
			);
		} finally {
			untrack();
		}
	}

	openStatsModal(): void {
		new GraphStatsModal(
			this.plugin.app,
			() => this.plugin.settings.uiLanguage,
			() => this.graphIndex.getStats(),
			() => this.runSync(false),
		).open();
	}

	openOnboardingModal(): void {
		new OnboardingWizardModal(
			this.plugin.app,
			this.plugin.settings,
			async (updatedSettings) => {
				this.plugin.settings = updatedSettings;
				await this.plugin.saveSettings();
				await this.runSync(true);
			},
		).open();
	}

	openPingModal(): void {
		new PingLlmModal(this.plugin.app, this.plugin).open();
	}

	openAnchorSearchModal(): void {
		const lang = this.plugin.settings.uiLanguage;
		new AnchorSearchModal({
			app: this.plugin.app,
			lang,
			nodes: this.graphIndex.getNodes(),
			events: this.eventManager.getEvents(),
			onSearch: (query, signal) =>
				this.vectorIndex.searchAnchors({
					query,
					nodes: this.graphIndex.getNodes(),
					topK: 5,
					provider: createEmbeddingProvider(this.plugin.settings),
					signal,
				}),
		}).open();
	}

	getSettings(): PluginSettings {
		return this.plugin.settings;
	}

	getDirtyCount(): number {
		return this.graphIndex.getDirtyCount();
	}

	getNodes(): ReturnType<GraphIndex['getNodes']> {
		return this.graphIndex.getNodes();
	}

	getActivePoolIds(): string[] {
		return this.entityPool.getActiveIds();
	}

	getCustomNodeIds(): string[] {
		return [...this.plugin.settings.customSelectedNodeIds];
	}

	getSavedChatHistory(): PersistedChatTurn[] {
		return trimChatHistory(
			this.plugin.settings.savedChatHistory,
			this.plugin.settings.historyTurns,
		);
	}

	onSettingsChanged(): void {
		this.entityPool.setMaxSize(this.plugin.settings.entityPoolSize);
		this.refreshChatViews();
	}

	private scheduleSaveSessionState(): void {
		this.plugin.settings.entityPoolSnapshot = this.entityPool.toSnapshot();
		if (this.persistTimerId !== null) {
			window.clearTimeout(this.persistTimerId);
		}
		this.persistTimerId = window.setTimeout(() => {
			this.persistTimerId = null;
			void this.plugin.saveSettings();
		}, SESSION_PERSIST_DEBOUNCE_MS);
	}

	removePoolEntity(nodeId: string): void {
		if (this.entityPool.removeEntity(nodeId)) {
			this.scheduleSaveSessionState();
		}
	}

	removeCustomNode(nodeId: string): void {
		if (this.plugin.settings.customSelectedNodeIds.includes(nodeId)) {
			this.plugin.settings.customSelectedNodeIds =
				this.plugin.settings.customSelectedNodeIds.filter(
					(id) => id !== nodeId,
				);
			this.scheduleSaveSessionState();
		}
	}

	clearChatSession(): void {
		this.entityPool.clear();
		this.plugin.settings.savedChatHistory = [];
		this.lastCachedInHistoryTitles = [];
		this.scheduleSaveSessionState();
	}

	saveChatHistory(history: PersistedChatTurn[]): void {
		this.plugin.settings.savedChatHistory = trimChatHistory(
			history,
			this.plugin.settings.historyTurns,
		);
		this.scheduleSaveSessionState();
	}

	openCustomContextPicker(): void {
		new CustomContextModal({
			app: this.plugin.app,
			lang: this.plugin.settings.uiLanguage,
			nodes: this.graphIndex.getNodes(),
			initialSelectedIds: this.plugin.settings.customSelectedNodeIds,
			contextWindowTokens: this.plugin.settings.contextWindowTokens,
			onConfirm: (selectedIds) => {
				this.plugin.settings.customSelectedNodeIds = selectedIds;
				this.scheduleSaveSessionState();
				this.refreshChatViews();
			},
		}).open();
	}

	async activateChatView(): Promise<void> {
		const workspace = this.plugin.app.workspace;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_LORE_CHAT)[0] ?? null;

		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) {
				return;
			}
			await leaf.setViewState({
				type: VIEW_TYPE_LORE_CHAT,
				active: true,
			});
		}

		await workspace.revealLeaf(leaf);
	}

	async toggleChatView(): Promise<void> {
		const leaves =
			this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_LORE_CHAT);
		if (leaves.length > 0) {
			for (const leaf of leaves) {
				leaf.detach();
			}
			return;
		}
		await this.activateChatView();
	}

	private refreshChatViews(): void {
		const leaves =
			this.plugin.app.workspace.getLeavesOfType(VIEW_TYPE_LORE_CHAT);
		for (const leaf of leaves) {
			if (leaf.view instanceof LoreChatView) {
				leaf.view.refreshUiState();
			}
		}
	}

	private async refreshCustomSelectedNodes(
		nodes: ReturnType<GraphIndex['getNodes']>,
		customNodeIds: readonly string[],
	): Promise<ReturnType<GraphIndex['getNodes']>> {
		if (customNodeIds.length === 0) {
			return nodes;
		}
		const customSet = new Set(customNodeIds);
		const app = this.plugin.app;
		const refreshed = [...nodes];

		for (let i = 0; i < refreshed.length; i++) {
			const node = refreshed[i]!;
			if (!customSet.has(node.id)) {
				continue;
			}
			const abstractFile = app.vault.getAbstractFileByPath(node.id);
			if (!(abstractFile instanceof TFile)) {
				continue;
			}
			const rawContent = await app.vault.cachedRead(abstractFile);
			const cache = app.metadataCache.getFileCache(abstractFile);
			const bodyStart = cache?.frontmatterPosition?.end.offset ?? 0;
			const freshContent = rawContent.slice(bodyStart).trim();
			refreshed[i] = {
				...node,
				content: freshContent,
				tokenCount: estimateTokens(freshContent),
			};
		}

		return refreshed;
	}

	private async searchAnchorsNonBlocking(params: {
		query: string;
		nodes: ReturnType<GraphIndex['getNodes']>;
		topK: number;
		signal?: AbortSignal;
	}): Promise<Awaited<ReturnType<VectorIndex['searchAnchors']>>> {
		const embProvider = createEmbeddingProvider(this.plugin.settings);
		const timeoutPromise = new Promise<null>((resolve) => {
			window.setTimeout(() => resolve(null), VECTOR_FALLBACK_TIMEOUT_MS);
		});

		try {
			const race = await Promise.race([
				this.vectorIndex.searchAnchors({
					query: params.query,
					nodes: params.nodes,
					topK: params.topK,
					provider: embProvider,
					signal: params.signal,
				}),
				timeoutPromise,
			]);
			if (race !== null) {
				return race;
			}
		} catch {
			// Fall back to pure local BM25 without blocking chat
		}

		return this.vectorIndex.searchAnchors({
			query: params.query,
			nodes: params.nodes,
			topK: params.topK,
			provider: null,
			signal: params.signal,
		});
	}

	async assembleContextForQuery(params: {
		query: string;
		mode: RetrievalMode;
		activePoolIds?: string[];
		customNodeIds?: string[];
		signal?: AbortSignal;
	}): Promise<AssembledContext> {
		let nodes = this.graphIndex.getNodes();
		const edges = this.graphIndex.getEdges();
		const events = this.eventManager.getEvents();

		const effectiveCustomIds =
			params.customNodeIds ?? this.plugin.settings.customSelectedNodeIds;
		if (effectiveCustomIds.length > 0) {
			nodes = await this.refreshCustomSelectedNodes(
				nodes,
				effectiveCustomIds,
			);
		}

		const anchorOutput =
			params.mode === 'MECHANICS' || params.mode === 'CUSTOM'
				? { results: [], usedVectors: false }
				: await this.searchAnchorsNonBlocking({
					query: params.query,
					nodes,
					topK: 25,
					signal: params.signal,
				});

		const mechanicsRulesText = await loadMechanicsRulesText(
			this.plugin.app,
			this.plugin.settings,
		);

		const result = assembleContext({
			query: params.query,
			requestedMode: params.mode,
			nodes,
			edges,
			events,
			settings: this.plugin.settings,
			anchorMatches: anchorOutput.results,
			vectorTypeWeights: anchorOutput.inferredTypeWeights,
			activePoolIds: params.activePoolIds,
			customNodeIds: effectiveCustomIds,
			mechanicsRulesText,
		});

		this.lastCachedInHistoryTitles = [];
		this.lastAssembledContext = result;
		await appendRetrievalTraceLog(this.plugin.app, this.pluginDir, {
			query: params.query,
			settings: this.plugin.settings,
			result,
		});

		return result;
	}

	async sendChatTurn(params: {
		query: string;
		mode: RetrievalMode;
		history: PersistedChatTurn[];
		signal: AbortSignal;
		onContextReady: (assembled: AssembledContext) => void;
		onToken: (token: string) => void;
	}): Promise<ChatTurnResult> {
		const settings = this.plugin.settings;
		const lang = settings.uiLanguage;
		let nodes = this.graphIndex.getNodes();
		const edges = this.graphIndex.getEdges();
		const events = this.eventManager.getEvents();

		this.entityPool.setMaxSize(settings.entityPoolSize);

		// 1. Lexical mention scan first; non-blocking vector fallback only if needed
		let precomputedAnchorMatches:
			| Awaited<ReturnType<VectorIndex['searchAnchors']>>['results']
			| undefined;
		let precomputedTypeWeights:
			| Awaited<ReturnType<VectorIndex['searchAnchors']>>['inferredTypeWeights']
			| undefined;

		if (params.mode !== 'MECHANICS' && params.mode !== 'CUSTOM') {
			const lexicalMentions = detectEntityMentionsInText(
				params.query,
				nodes,
			);
			const anchorOutput = await this.searchAnchorsNonBlocking({
				query: params.query,
				nodes,
				topK: 25,
				signal: params.signal,
			});
			precomputedAnchorMatches = anchorOutput.results;
			precomputedTypeWeights = anchorOutput.inferredTypeWeights;

			const vectorCandidateIds =
				lexicalMentions.length === 0 && anchorOutput.usedVectors
					? anchorOutput.results
						.filter((m) => m.vectorScore >= VECTOR_MENTION_THRESHOLD)
						.map((m) => m.nodeId)
					: [];

			this.entityPool.updateFromMessage({
				message: params.query,
				nodes,
				vectorCandidateIds,
			});
			this.scheduleSaveSessionState();
		}

		if (settings.customSelectedNodeIds.length > 0) {
			nodes = await this.refreshCustomSelectedNodes(
				nodes,
				settings.customSelectedNodeIds,
			);
		}

		// 2. Assemble Delta-RAG context against still-active trimmed history turns
		const trimmedHistory = trimChatHistory(
			params.history,
			settings.historyTurns,
		);
		const deliveredFromHistory =
			collectDeliveredContextFromHistory(trimmedHistory);
		const mechanicsRulesText = await loadMechanicsRulesText(
			this.plugin.app,
			settings,
		);

		const assembled = assembleContext({
			query: params.query,
			requestedMode: params.mode,
			nodes,
			edges,
			events,
			settings,
			anchorMatches: precomputedAnchorMatches,
			vectorTypeWeights: precomputedTypeWeights,
			activePoolIds: this.entityPool.getActiveIds(),
			customNodeIds: settings.customSelectedNodeIds,
			deliveredNoteSignatures:
				params.mode === 'MECHANICS'
					? undefined
					: deliveredFromHistory.noteSignatures,
			mechanicsRulesText,
		});

		const isMechanics = assembled.trace.resolvedMode === 'MECHANICS';
		const nodeTitleById = new Map(nodes.map((node) => [node.id, node.title]));
		const cachedNoteTitles: string[] = [];
		if (!isMechanics) {
			for (const nodeId of deliveredFromHistory.noteSignatures.keys()) {
				if (!assembled.deliveredNoteSignatures?.[nodeId]) {
					cachedNoteTitles.push(nodeTitleById.get(nodeId) ?? nodeId);
				}
			}
		}
		this.lastCachedInHistoryTitles = isMechanics ? [] : cachedNoteTitles;

		this.lastAssembledContext = assembled;
		await appendRetrievalTraceLog(this.plugin.app, this.pluginDir, {
			query: params.query,
			settings,
			result: assembled,
		});
		params.onContextReady(assembled);

		// 3. Build concise system prompt + append-only history + delta-context user turn
		const systemPrompt = isMechanics
			? assembled.contextText || mechanicsRulesText
			: getChatLoreSystemPrompt(lang);

		const lastUserContent = isMechanics
			? params.query
			: formatUserMessageWithContext(
					params.query,
					assembled.contextText,
					lang,
					cachedNoteTitles,
				);
		const llmMessages = [
			...trimmedHistory.map((turn) => ({
				role: turn.role,
				content: turn.llmContent ?? turn.content,
			})),
			{ role: 'user' as const, content: lastUserContent },
		];

		const provider = createLlmProvider(settings);
		const streamResult = await provider.stream({
			system: systemPrompt,
			messages: llmMessages,
			temperature: 0.4,
			signal: params.signal,
			onToken: params.onToken,
		});

		// 4. Calibrate tokenizer across ENTIRE input payload (system + context + history + query)
		const totalEstimatedInput =
			estimateTokens(systemPrompt, settings.modelName) +
			llmMessages.reduce(
				(sum, msg) =>
					sum + estimateTokens(msg.content, settings.modelName),
				0,
			);
		const totalEstimatedOutput = estimateTokens(
			streamResult.text,
			settings.modelName,
		);

		if (streamResult.usage?.input !== undefined) {
			calibrateTokenizer(
				streamResult.usage.input,
				totalEstimatedInput,
				settings.modelName,
			);
		}

		return {
			assembled,
			assistantText: streamResult.text,
			userLlmContent: lastUserContent,
			deliveredNoteSignatures: isMechanics
				? undefined
				: assembled.deliveredNoteSignatures,
			deliveredEventSignatures: undefined,
			usage: streamResult.usage,
			estimatedInputTokens: totalEstimatedInput,
			estimatedOutputTokens: totalEstimatedOutput,
		};
	}

	openContextInspectorModal(): void {
		new ContextInspectorModal({
			app: this.plugin.app,
			lang: this.plugin.settings.uiLanguage,
			nodes: this.graphIndex.getNodes(),
			initialResult: this.lastAssembledContext,
			initialCachedInHistoryTitles: this.lastCachedInHistoryTitles,
			onAssemble: (query, mode, signal) =>
				this.assembleContextForQuery({ query, mode, signal }),
		}).open();
	}

	openNoteMetadataModal(targetFile?: TFile | null): void {
		const app = this.plugin.app;
		const file = targetFile ?? app.workspace.getActiveFile();
		const lang = this.plugin.settings.uiLanguage;

		if (!file || file.extension !== 'md') {
			new Notice(t(lang, 'parseSessionNoActiveFile'));
			return;
		}

		new NoteMetadataModal({
			app,
			file,
			settings: this.plugin.settings,
			stateOverride: this.eventManager.getEntityStateOverride(file.path),
			onSave: async (patch) => {
				try {
					const existingFm =
						app.metadataCache.getFileCache(file)?.frontmatter;
					const hasFmType = existingFm?.type !== undefined;
					const hasFmStatus =
						existingFm?.status !== undefined ||
						existingFm?.status_note !== undefined ||
						existingFm?.statusNote !== undefined;

					if (patch.status === undefined) {
						await this.eventManager.clearEntityStateOverride(
							file.path,
						);
					} else if (!hasFmStatus) {
						await this.eventManager.setEntityStateOverrides({
							[file.path]: {
								statusType: patch.status as StatusType,
								statusNote: patch.statusNote ?? '',
								updatedAt: Date.now(),
							},
						});
					}

					const shouldTouchFrontmatter =
						patch.type !== undefined ||
						hasFmType ||
						hasFmStatus;

					if (shouldTouchFrontmatter) {
						this.markSelfMetadataUpdate(file.path);
						await app.fileManager.processFrontMatter(
							file,
							(frontmatter: Record<string, unknown>) => {
								if (patch.type === undefined) {
									delete frontmatter.type;
								} else {
									frontmatter.type = patch.type;
								}
								if (hasFmStatus) {
									if (patch.status === undefined) {
										delete frontmatter.status;
									} else {
										frontmatter.status = patch.status;
									}
									if (patch.statusNote === undefined) {
										delete frontmatter.status_note;
										delete frontmatter.statusNote;
									} else {
										frontmatter.status_note =
											patch.statusNote;
									}
								}
							},
						);
					}

					const updatedNode = await this.graphIndex.refreshSingleFile(
						file,
						shouldTouchFrontmatter
							? {
								type: patch.type,
								status: hasFmStatus
									? patch.status
									: undefined,
								status_note: hasFmStatus
									? patch.statusNote
									: undefined,
							}
							: undefined,
					);

					new Notice(
						formatMessage(t(lang, 'noteBarSavedNotice'), {
							title: file.basename,
							type: updatedNode?.type ?? patch.type ?? 'UNTYPED',
							status:
								updatedNode?.staticState.statusType ??
								patch.status ??
								'UNKNOWN',
						}),
					);
				} catch (error) {
					this.pendingSelfMetadataUpdates.delete(file.path);
					const msg =
						error instanceof Error ? error.message : String(error);
					new Notice(
						formatMessage(t(lang, 'syncErrorNotice'), {
							error: msg,
						}),
					);
				}
			},
		}).open();
	}

	async ensureCloudConsentIfNeeded(
		provider: LlmProviderId = this.plugin.settings.llmProvider,
	): Promise<boolean> {
		const settings = this.plugin.settings;
		if (provider === 'ollama' || settings.cloudConsentGiven) {
			return true;
		}

		return new Promise<boolean>((resolve) => {
			new CloudConsentModal(
				this.plugin.app,
				settings.uiLanguage,
				PROVIDER_LABELS[provider] ?? provider,
				(accepted) => {
					resolve(accepted);
				},
			).open();
		}).then(async (accepted) => {
			if (accepted) {
				this.plugin.settings.cloudConsentGiven = true;
				await this.plugin.saveSettings();
				this.refreshChatViews();
			}
			return accepted;
		});
	}

	private markSelfMetadataUpdate(filePath: string): void {
		this.pendingSelfMetadataUpdates.add(filePath);
		window.setTimeout(() => {
			this.pendingSelfMetadataUpdates.delete(filePath);
		}, 2000);
	}

	private async applyEventStateChangesToNotes(
		drafts: SessionEvent[],
	): Promise<void> {
		const nodes = this.graphIndex.getNodes();
		const updates: Record<string, PersistedEntityStateOverride> = {};
		const now = Date.now();

		for (const draft of drafts) {
			for (const sc of draft.stateChanges) {
				const subjectName = sc.subject.trim();
				if (!subjectName) {
					continue;
				}
				const match = matchEntityName(subjectName, nodes);
				if (match.id === null) {
					continue;
				}
				updates[match.id] = {
					statusType: sc.newStatusType,
					statusNote: sc.newStatusNote.trim(),
					updatedAt: now,
				};
			}
		}

		if (Object.keys(updates).length === 0) {
			return;
		}

		await this.eventManager.setEntityStateOverrides(updates);
		await this.graphIndex.applyEntityStateOverrides(updates);
	}

	isSessionNote(file?: TFile | null): boolean {
		if (!file || file.extension !== 'md') {
			return false;
		}
		return isPathInSessionFolder(
			file.path,
			this.plugin.settings.sessionFolder,
		);
	}

	async parseSessionFile(targetFile?: TFile | null): Promise<void> {
		const app = this.plugin.app;
		const lang = this.plugin.settings.uiLanguage;
		const file = targetFile ?? app.workspace.getActiveFile();

		if (!file || file.extension !== 'md') {
			new Notice(t(lang, 'parseSessionNoActiveFile'));
			return;
		}

		if (!this.isSessionNote(file)) {
			new Notice(t(lang, 'parseSessionNotInSessionFolder'));
			return;
		}

		const consentOk = await this.ensureCloudConsentIfNeeded();
		if (!consentOk) {
			new Notice(t(lang, 'llmErrorCloudConsent'));
			return;
		}

		const cache = app.metadataCache.getFileCache(file);
		const initialSessionId = determineSessionId({
			frontmatter: cache?.frontmatter,
			title: file.basename,
			sessionNumberPattern: this.plugin.settings.sessionNumberPattern,
			existingEvents: this.eventManager.getEvents(),
		});
		const nodes = this.graphIndex.getNodes();

		new SessionEventPreviewModal({
			app,
			lang,
			sourceNoteId: file.path,
			sessionId: initialSessionId,
			initialDrafts: [],
			nodes,
			runExtraction: async (modalSignal) => {
				const pluginController = new AbortController();
				const untrack = this.trackAbortController(pluginController);
				const onModalAbort = (): void => {
					pluginController.abort();
				};
				modalSignal.addEventListener('abort', onModalAbort, {
					once: true,
				});
				if (modalSignal.aborted) {
					pluginController.abort();
				}

				try {
					const currentNodes = this.graphIndex.getNodes();
					const llmProvider = createLlmProvider(this.plugin.settings);
					return await this.eventManager.extractSessionEventsFromFile(
						{
							file,
							nodes: currentNodes,
							llmProvider,
							settings: this.plugin.settings,
							signal: pluginController.signal,
						},
					);
				} finally {
					modalSignal.removeEventListener('abort', onModalAbort);
					untrack();
				}
			},
			onApply: async (sessionId, drafts) => {
				await this.eventManager.applySessionEventsForNote({
					sourceNoteId: file.path,
					sessionId,
					drafts,
					nodes: this.graphIndex.getNodes(),
				});
				await this.applyEventStateChangesToNotes(drafts);
			},
		}).open();
	}

	private updateStatusBar(dirtyCount: number): void {
		if (!this.statusBarEl) {
			return;
		}
		const lang = this.plugin.settings.uiLanguage;
		if (dirtyCount > 0) {
			this.statusBarEl.setText(
				formatMessage(t(lang, 'statusBarDirty'), { count: dirtyCount }),
			);
			this.statusBarEl.addClass('lore-status-bar-dirty');
		} else {
			this.statusBarEl.setText(t(lang, 'statusBarSynced'));
			this.statusBarEl.removeClass('lore-status-bar-dirty');
		}
	}

	dispose(): void {
		if (this.persistTimerId !== null) {
			window.clearTimeout(this.persistTimerId);
			this.persistTimerId = null;
			this.plugin.settings.entityPoolSnapshot =
				this.entityPool.toSnapshot();
			void this.plugin.saveSettings();
		}
		for (const controller of this.activeAbortControllers) {
			controller.abort();
		}
		this.activeAbortControllers.clear();
		this.pendingSelfMetadataUpdates.clear();
		this.unsubscribeDirty?.();
		this.unsubscribeDirty = null;
		this.storage.close();
	}
}
