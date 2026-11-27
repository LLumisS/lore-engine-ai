import { Modal, Notice, Plugin, Setting, type App } from 'obsidian';
import { formatMessage, t } from '../i18n';
import {
	createEmbeddingProvider,
	createLlmProvider,
} from '../llm/llmProvider';
import { getPingSystemPrompt } from '../llm/prompts';
import { formatLlmError, isAbortError } from '../llm/streaming';
import type { LlmProviderId, PluginSettings, UiLanguage } from '../types';

export interface LoreEnginePluginHost extends Plugin {
	settings: PluginSettings;
	saveSettings(): Promise<void>;
	openPingModal(): void;
	openOnboardingModal(): void;
	trackAbortController(controller: AbortController): () => void;
}

export const PROVIDER_LABELS: Record<LlmProviderId, string> = {
	ollama: 'Ollama',
	openai: 'OpenAI',
	anthropic: 'Anthropic',
	gemini: 'Google Gemini',
};

export const EMBEDDING_PROVIDER_LABELS: Record<
	'ollama' | 'openai' | 'gemini',
	string
> = {
	ollama: 'Ollama',
	openai: 'OpenAI',
	gemini: 'Google Gemini',
};

export class CloudConsentModal extends Modal {
	private readonly lang: UiLanguage;
	private readonly providerLabel: string;
	private readonly onResult: (accepted: boolean) => void;
	private resolved = false;

	constructor(
		app: App,
		lang: UiLanguage,
		providerLabel: string,
		onResult: (accepted: boolean) => void,
	) {
		super(app);
		this.lang = lang;
		this.providerLabel = providerLabel;
		this.onResult = onResult;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('lore-modal');

		new Setting(contentEl)
			.setName(t(this.lang, 'consentModalTitle'))
			.setHeading();

		contentEl.createEl('p', {
			cls: 'lore-privacy-note',
			text: formatMessage(t(this.lang, 'consentModalBody'), {
				provider: this.providerLabel,
			}),
		});

		new Setting(contentEl)
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'consentDeclineButton')).onClick(
					() => {
						this.finish(false);
					},
				);
			})
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'consentAcceptButton'))
					.setCta()
					.onClick(() => {
						this.finish(true);
					});
			});
	}

	private finish(accepted: boolean): void {
		if (this.resolved) {
			return;
		}
		this.resolved = true;
		this.close();
		this.onResult(accepted);
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.resolved) {
			this.resolved = true;
			this.onResult(false);
		}
	}
}

export class PingLlmModal extends Modal {
	private readonly host: LoreEnginePluginHost;
	private promptValue: string;
	private abortController: AbortController | null = null;
	private untrackController: (() => void) | null = null;
	private isStreaming = false;

	private outputEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private sendBtnEl: HTMLButtonElement | null = null;
	private embBtnEl: HTMLButtonElement | null = null;
	private abortBtnEl: HTMLButtonElement | null = null;

	constructor(app: App, host: LoreEnginePluginHost) {
		super(app);
		this.host = host;
		this.promptValue = t(host.settings.uiLanguage, 'pingDefaultPrompt');
	}

	onOpen(): void {
		const { contentEl } = this;
		const lang = this.host.settings.uiLanguage;
		const settings = this.host.settings;

		contentEl.empty();
		contentEl.addClass('lore-modal');

		const chatInfo = formatMessage(t(lang, 'pingProviderInfo'), {
			provider: PROVIDER_LABELS[settings.llmProvider],
			model: settings.modelName,
		});
		const embProviderLabel =
			settings.embeddingProvider === 'anthropic'
				? 'Anthropic'
				: EMBEDDING_PROVIDER_LABELS[settings.embeddingProvider];
		const embInfo = formatMessage(t(lang, 'pingEmbeddingInfo'), {
			provider: embProviderLabel,
			model: settings.embeddingModel,
		});

		new Setting(contentEl)
			.setName(t(lang, 'pingModalTitle'))
			.setDesc(`${chatInfo} | ${embInfo}`)
			.setHeading();

		new Setting(contentEl)
			.setName(t(lang, 'pingPromptLabel'))
			.addTextArea((area) => {
				area.inputEl.addClass('lore-textarea');
				area.inputEl.rows = 3;
				area.setValue(this.promptValue).onChange((val) => {
					this.promptValue = val;
				});
			});

		const controls = new Setting(contentEl);
		controls.addButton((btn) => {
			btn.setButtonText(t(lang, 'pingStartButton'))
				.setCta()
				.onClick(() => {
					void this.startPing();
				});
			this.sendBtnEl = btn.buttonEl;
		});
		controls.addButton((btn) => {
			btn.setButtonText(t(lang, 'pingEmbeddingButton')).onClick(() => {
				void this.startEmbeddingPing();
			});
			this.embBtnEl = btn.buttonEl;
		});
		controls.addButton((btn) => {
			btn.setButtonText(t(lang, 'pingAbortButton')).onClick(() => {
				this.abortController?.abort();
			});
			btn.buttonEl.disabled = true;
			this.abortBtnEl = btn.buttonEl;
		});

		this.outputEl = contentEl.createDiv({ cls: 'lore-ping-output' });
		this.statusEl = contentEl.createDiv({
			cls: 'lore-ping-status lore-muted',
			text: t(lang, 'pingStatusIdle'),
		});
	}

	private setStreamingState(active: boolean): void {
		this.isStreaming = active;
		if (this.sendBtnEl) {
			this.sendBtnEl.disabled = active;
		}
		if (this.embBtnEl) {
			this.embBtnEl.disabled = active;
		}
		if (this.abortBtnEl) {
			this.abortBtnEl.disabled = !active;
		}
	}

	private setStatus(text: string, isError = false): void {
		if (!this.statusEl) {
			return;
		}
		this.statusEl.setText(text);
		if (isError) {
			this.statusEl.addClass('lore-ping-error');
			this.statusEl.removeClass('lore-muted');
		} else {
			this.statusEl.removeClass('lore-ping-error');
			this.statusEl.addClass('lore-muted');
		}
	}

	private async ensureCloudConsentIfNeeded(
		provider: LlmProviderId,
	): Promise<boolean> {
		const settings = this.host.settings;
		if (provider === 'ollama' || settings.cloudConsentGiven) {
			return true;
		}

		return new Promise<boolean>((resolve) => {
			new CloudConsentModal(
				this.app,
				settings.uiLanguage,
				PROVIDER_LABELS[provider],
				(accepted) => {
					resolve(accepted);
				},
			).open();
		}).then(async (accepted) => {
			if (accepted) {
				this.host.settings.cloudConsentGiven = true;
				await this.host.saveSettings();
			}
			return accepted;
		});
	}

	private async startPing(): Promise<void> {
		if (this.isStreaming) {
			return;
		}

		const lang = this.host.settings.uiLanguage;
		const consentOk = await this.ensureCloudConsentIfNeeded(
			this.host.settings.llmProvider,
		);
		if (!consentOk) {
			this.setStatus(t(lang, 'llmErrorCloudConsent'), true);
			return;
		}

		const controller = new AbortController();
		this.abortController = controller;
		this.untrackController = this.host.trackAbortController(controller);

		let accumulated = '';
		this.outputEl?.setText('');
		this.setStreamingState(true);
		this.setStatus(t(lang, 'pingStatusStreaming'));

		try {
			const provider = createLlmProvider(this.host.settings);
			const prompt =
				this.promptValue.trim() || t(lang, 'pingDefaultPrompt');
			const result = await provider.stream({
				system: getPingSystemPrompt(lang),
				messages: [{ role: 'user', content: prompt }],
				temperature: 0.2,
				signal: controller.signal,
				onToken: (token) => {
					accumulated += token;
					this.outputEl?.setText(accumulated);
				},
			});

			const inputCount =
				result.usage?.input !== undefined
					? String(result.usage.input)
					: '-';
			const outputCount =
				result.usage?.output !== undefined
					? String(result.usage.output)
					: '-';
			this.setStatus(
				formatMessage(t(lang, 'pingStatusDone'), {
					input: inputCount,
					output: outputCount,
				}),
			);
		} catch (error) {
			if (isAbortError(error)) {
				this.setStatus(t(lang, 'pingStatusAborted'));
			} else {
				const formatted = formatLlmError(
					error,
					lang,
					this.host.settings.llmProvider,
					{
						model: this.host.settings.modelName,
						ollamaUrl: this.host.settings.ollamaUrl,
					},
				);
				this.setStatus(formatted, true);
				new Notice(formatted);
			}
		} finally {
			this.untrackController?.();
			this.untrackController = null;
			this.abortController = null;
			this.setStreamingState(false);
		}
	}

	private async startEmbeddingPing(): Promise<void> {
		if (this.isStreaming) {
			return;
		}

		const lang = this.host.settings.uiLanguage;
		const embProviderId = this.host.settings.embeddingProvider;
		const embProvider = createEmbeddingProvider(this.host.settings);
		if (!embProvider) {
			this.setStatus(t(lang, 'pingEmbeddingUnsupported'), true);
			return;
		}

		const consentOk = await this.ensureCloudConsentIfNeeded(embProviderId);
		if (!consentOk) {
			this.setStatus(t(lang, 'llmErrorCloudConsent'), true);
			return;
		}

		const controller = new AbortController();
		this.abortController = controller;
		this.untrackController = this.host.trackAbortController(controller);

		this.outputEl?.setText('');
		this.setStreamingState(true);
		this.setStatus(t(lang, 'pingStatusEmbedding'));

		const startedAt = Date.now();
		try {
			const prompt =
				this.promptValue.trim() || t(lang, 'pingDefaultPrompt');
			const vectors = await embProvider.embed([prompt], controller.signal);
			const elapsedMs = Date.now() - startedAt;
			const firstVector = vectors[0] ?? [];
			const preview = firstVector
				.slice(0, 6)
				.map((v) => v.toFixed(4))
				.join(', ');

			this.outputEl?.setText(
				`[${preview}${firstVector.length > 6 ? ', ...' : ''}]`,
			);
			this.setStatus(
				formatMessage(t(lang, 'pingStatusEmbeddingDone'), {
					dim: firstVector.length,
					ms: elapsedMs,
				}),
			);
		} catch (error) {
			if (isAbortError(error)) {
				this.setStatus(t(lang, 'pingStatusAborted'));
			} else {
				const formatted = formatLlmError(error, lang, embProviderId, {
					model: this.host.settings.embeddingModel,
					ollamaUrl: this.host.settings.ollamaUrl,
				});
				this.setStatus(formatted, true);
				new Notice(formatted);
			}
		} finally {
			this.untrackController?.();
			this.untrackController = null;
			this.abortController = null;
			this.setStreamingState(false);
		}
	}

	onClose(): void {
		this.abortController?.abort();
		this.abortController = null;
		this.untrackController?.();
		this.untrackController = null;
		this.contentEl.empty();
	}
}
