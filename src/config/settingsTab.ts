import {
	PluginSettingTab,
	Setting,
	type App,
	type DropdownComponent,
	type TextComponent,
	type ToggleComponent,
} from 'obsidian';
import { formatMessage, t } from '../i18n';
import { fetchOllamaModels } from '../llm/ollamaClient';
import { formatLlmError } from '../llm/streaming';
import { Notice } from 'obsidian';
import {
	DEFAULT_CHAT_MODELS,
	DEFAULT_EMBEDDING_MODELS,
	DEFAULT_SETTINGS,
} from '../settings';
import type { LlmProviderId, UiLanguage } from '../types';
import {
	CloudConsentModal,
	EMBEDDING_PROVIDER_LABELS,
	PROVIDER_LABELS,
	PingLlmModal,
	type LoreEnginePluginHost,
} from './llmModals';
import {
	renderMechanicsPromptSetting,
	renderRagAndExperimentSettings,
} from './ragSettingsSection';

export {
	CloudConsentModal,
	EMBEDDING_PROVIDER_LABELS,
	PROVIDER_LABELS,
	PingLlmModal,
	type LoreEnginePluginHost,
};

// Obsidian 1.12.3 typings and minAppVersion 1.0.0 do not expose getSettingDefinitions().
export class LoreEngineSettingTab extends PluginSettingTab {
	private readonly host: LoreEnginePluginHost;
	private detectedOllamaModels: string[] = [];
	private providerFieldsEl: HTMLElement | null = null;
	private embeddingFieldsEl: HTMLElement | null = null;
	private cloudConsentToggle: ToggleComponent | null = null;
	private llmProviderDropdown: DropdownComponent | null = null;
	private modelTextInput: TextComponent | null = null;
	private showAdvancedSettings = false;

	constructor(app: App, host: LoreEnginePluginHost) {
		super(app, host);
		this.host = host;
	}

	display(): void {
		const { containerEl } = this;
		const prevScrollTop = containerEl.scrollTop;
		const prevParentScrollTop = containerEl.parentElement?.scrollTop ?? 0;
		const settings = this.host.settings;
		const lang = settings.uiLanguage;

		this.providerFieldsEl = null;
		this.embeddingFieldsEl = null;
		this.cloudConsentToggle = null;
		this.llmProviderDropdown = null;
		this.modelTextInput = null;

		containerEl.empty();

		new Setting(containerEl)
			.setName(t(lang, 'settingsHeadingGeneral'))
			.setHeading();

		new Setting(containerEl)
			.setName(t(lang, 'settingsLanguageName'))
			.setDesc(t(lang, 'settingsLanguageDesc'))
			.addDropdown((dropdown) => {
				dropdown
					.addOption('uk', t(lang, 'settingsLanguageUk'))
					.addOption('ru', t(lang, 'settingsLanguageRu'))
					.addOption('en', t(lang, 'settingsLanguageEn'))
					.setValue(settings.uiLanguage)
					.onChange(async (value) => {
						this.host.settings.uiLanguage = value as UiLanguage;
						await this.host.saveSettings();
						this.display();
					});
			});

		new Setting(containerEl)
			.setName(t(lang, 'settingsHeadingPrivacy'))
			.setHeading();

		containerEl.createDiv({
			cls: 'lore-privacy-note',
			text: t(lang, 'settingsPrivacyNotice'),
		});

		new Setting(containerEl)
			.setName(t(lang, 'settingsCloudConsentName'))
			.setDesc(t(lang, 'settingsCloudConsentDesc'))
			.addToggle((toggle) => {
				this.cloudConsentToggle = toggle;
				toggle
					.setValue(settings.cloudConsentGiven)
					.onChange(async (value) => {
						if (value) {
							new CloudConsentModal(
								this.app,
								lang,
								PROVIDER_LABELS[this.host.settings.llmProvider],
								(accepted) => {
									void (async () => {
										this.host.settings.cloudConsentGiven =
											accepted;
										await this.host.saveSettings();
										this.cloudConsentToggle?.setValue(
											accepted,
										);
									})();
								},
							).open();
							return;
						}
						this.host.settings.cloudConsentGiven = false;
						await this.host.saveSettings();
					});
			});

		new Setting(containerEl)
			.setName(t(lang, 'settingsHeadingLlm'))
			.setHeading();

		new Setting(containerEl)
			.setName(t(lang, 'settingsProviderName'))
			.setDesc(t(lang, 'settingsProviderDesc'))
			.addDropdown((dropdown) => {
				this.llmProviderDropdown = dropdown;
				dropdown
					.addOptions(PROVIDER_LABELS)
					.setValue(settings.llmProvider)
					.onChange(async (rawValue) => {
						const nextProvider = rawValue as LlmProviderId;
						if (
							nextProvider !== 'ollama' &&
							!this.host.settings.cloudConsentGiven
						) {
							new CloudConsentModal(
								this.app,
								lang,
								PROVIDER_LABELS[nextProvider],
								(accepted) => {
									void (async () => {
										if (accepted) {
											this.host.settings.cloudConsentGiven = true;
											this.switchLlmProvider(nextProvider);
											this.cloudConsentToggle?.setValue(
												true,
											);
										} else {
											this.switchLlmProvider('ollama');
											this.llmProviderDropdown?.setValue(
												'ollama',
											);
										}
										await this.host.saveSettings();
										this.renderProviderSpecificSettings();
									})();
								},
							).open();
							return;
						}
						this.switchLlmProvider(nextProvider);
						await this.host.saveSettings();
						this.renderProviderSpecificSettings();
					});
			});

		this.providerFieldsEl = containerEl.createDiv({
			cls: 'lore-provider-fields',
		});
		this.renderProviderSpecificSettings();

		new Setting(containerEl)
			.setName(t(lang, 'settingsEmbeddingProviderName'))
			.setDesc(t(lang, 'settingsEmbeddingProviderDesc'))
			.addDropdown((dropdown) => {
				const currentEmb =
					settings.embeddingProvider === 'anthropic'
						? 'ollama'
						: settings.embeddingProvider;
				dropdown
					.addOptions(EMBEDDING_PROVIDER_LABELS)
					.setValue(currentEmb)
					.onChange(async (rawValue) => {
						const nextEmb = rawValue as
							| 'ollama'
							| 'openai'
							| 'gemini';
						if (
							nextEmb !== 'ollama' &&
							!this.host.settings.cloudConsentGiven
						) {
							new CloudConsentModal(
								this.app,
								lang,
								EMBEDDING_PROVIDER_LABELS[nextEmb],
								(accepted) => {
									void (async () => {
										if (accepted) {
											this.host.settings.cloudConsentGiven = true;
											this.switchEmbeddingProvider(
												nextEmb,
											);
											this.cloudConsentToggle?.setValue(
												true,
											);
										} else {
											this.switchEmbeddingProvider(
												'ollama',
											);
											dropdown.setValue('ollama');
										}
										await this.host.saveSettings();
										this.renderEmbeddingSpecificSettings();
									})();
								},
							).open();
							return;
						}
						this.switchEmbeddingProvider(nextEmb);
						await this.host.saveSettings();
						this.renderEmbeddingSpecificSettings();
					});
			});

		this.embeddingFieldsEl = containerEl.createDiv({
			cls: 'lore-provider-fields',
		});
		this.renderEmbeddingSpecificSettings();

		new Setting(containerEl)
			.setName(t(lang, 'settingsTestLlmName'))
			.setDesc(t(lang, 'settingsTestLlmDesc'))
			.addButton((btn) => {
				btn.setButtonText(t(lang, 'commandPingLlmName'))
					.setCta()
					.onClick(() => {
						this.host.openPingModal();
					});
			});

		new Setting(containerEl)
			.setName(t(lang, 'settingsHeadingVault'))
			.setHeading();

		new Setting(containerEl)
			.setName(t(lang, 'settingsOpenOnboardingName'))
			.setDesc(t(lang, 'settingsOpenOnboardingDesc'))
			.addButton((btn) => {
				btn.setButtonText(t(lang, 'commandOnboardingName')).onClick(
					() => {
						this.host.openOnboardingModal();
					},
				);
			});

		renderMechanicsPromptSetting(containerEl, this.host);

		const advancedToggleSetting = new Setting(containerEl).setName(
			t(lang, 'settingsHeadingAdvanced'),
		);
		const advancedContainer = containerEl.createDiv({
			cls: 'lore-advanced-settings',
		});

		const renderAdvancedBlock = (): void => {
			advancedContainer.empty();
			if (this.showAdvancedSettings) {
				advancedContainer.show();
				renderRagAndExperimentSettings(
					advancedContainer,
					this.host,
					renderAdvancedBlock,
				);
			} else {
				advancedContainer.hide();
			}
		};

		advancedToggleSetting.addButton((btn) => {
			const updateLabel = (): void => {
				btn.setButtonText(
					t(
						lang,
						this.showAdvancedSettings
							? 'settingsHideAdvancedBtn'
							: 'settingsShowAdvancedBtn',
					),
				);
			};
			updateLabel();
			btn.onClick(() => {
				this.showAdvancedSettings = !this.showAdvancedSettings;
				updateLabel();
				renderAdvancedBlock();
			});
		});

		renderAdvancedBlock();

		if (prevScrollTop > 0 || prevParentScrollTop > 0) {
			containerEl.scrollTop = prevScrollTop;
			if (containerEl.parentElement) {
				containerEl.parentElement.scrollTop = prevParentScrollTop;
			}
			window.requestAnimationFrame(() => {
				containerEl.scrollTop = prevScrollTop;
				if (containerEl.parentElement) {
					containerEl.parentElement.scrollTop = prevParentScrollTop;
				}
			});
		}
	}

	private switchLlmProvider(nextProvider: LlmProviderId): void {
		const prevProvider = this.host.settings.llmProvider;
		this.host.settings.chatModels = {
			...this.host.settings.chatModels,
			[prevProvider]: this.host.settings.modelName,
		};
		this.host.settings.llmProvider = nextProvider;
		this.host.settings.modelName =
			this.host.settings.chatModels[nextProvider] ??
			DEFAULT_CHAT_MODELS[nextProvider] ??
			'';
	}

	private switchEmbeddingProvider(
		nextProvider: 'ollama' | 'openai' | 'gemini',
	): void {
		const prevProvider = this.host.settings.embeddingProvider;
		this.host.settings.embeddingModels = {
			...this.host.settings.embeddingModels,
			[prevProvider]: this.host.settings.embeddingModel,
		};
		this.host.settings.embeddingProvider = nextProvider;
		this.host.settings.embeddingModel =
			this.host.settings.embeddingModels[nextProvider] ??
			DEFAULT_EMBEDDING_MODELS[nextProvider] ??
			'';
	}

	private renderProviderSpecificSettings(): void {
		if (!this.providerFieldsEl) {
			return;
		}
		const target = this.providerFieldsEl;
		const settings = this.host.settings;
		const lang = settings.uiLanguage;
		const activeProvider = settings.llmProvider;

		this.modelTextInput = null;
		target.empty();

		if (activeProvider === 'ollama') {
			new Setting(target)
				.setName(t(lang, 'settingsOllamaUrlName'))
				.setDesc(t(lang, 'settingsOllamaUrlDesc'))
				.addText((text) => {
					text.setPlaceholder(DEFAULT_SETTINGS.ollamaUrl)
						.setValue(settings.ollamaUrl)
						.onChange(async (value) => {
							this.host.settings.ollamaUrl = value.trim();
							await this.host.saveSettings();
						});
				})
				.addButton((btn) => {
					btn.setButtonText(
						t(lang, 'settingsRefreshModelsBtn'),
					).onClick(() => {
						void this.refreshOllamaModels();
					});
				});

			if (this.detectedOllamaModels.length > 0) {
				new Setting(target)
					.setName(t(lang, 'settingsModelName'))
					.addDropdown((dropdown) => {
						for (const model of this.detectedOllamaModels) {
							dropdown.addOption(model, model);
						}
						if (
							this.detectedOllamaModels.includes(
								settings.modelName,
							)
						) {
							dropdown.setValue(settings.modelName);
						}
						dropdown.onChange(async (value) => {
							this.host.settings.modelName = value;
							this.host.settings.chatModels = {
								...this.host.settings.chatModels,
								ollama: value,
							};
							this.modelTextInput?.setValue(value);
							await this.host.saveSettings();
						});
					});
			}
		} else {
			this.addUnifiedApiKeySetting(target, activeProvider);
		}

		const currentChatModel =
			settings.chatModels[activeProvider] ?? settings.modelName;
		new Setting(target)
			.setName(t(lang, 'settingsModelName'))
			.setDesc(t(lang, 'settingsModelDesc'))
			.addText((text) => {
				this.modelTextInput = text;
				text.setValue(currentChatModel).onChange(async (value) => {
					const trimmed = value.trim();
					this.host.settings.modelName = trimmed;
					this.host.settings.chatModels = {
						...this.host.settings.chatModels,
						[activeProvider]: trimmed,
					};
					await this.host.saveSettings();
				});
			});
	}

	private renderEmbeddingSpecificSettings(): void {
		if (!this.embeddingFieldsEl) {
			return;
		}
		const target = this.embeddingFieldsEl;
		const settings = this.host.settings;
		const lang = settings.uiLanguage;
		const activeEmb =
			settings.embeddingProvider === 'anthropic'
				? 'ollama'
				: settings.embeddingProvider;

		target.empty();

		const currentEmbModel =
			settings.embeddingModels[activeEmb] ?? settings.embeddingModel;
		new Setting(target)
			.setName(t(lang, 'settingsEmbeddingModelName'))
			.setDesc(t(lang, 'settingsEmbeddingModelDesc'))
			.addText((text) => {
				text.setValue(currentEmbModel).onChange(async (value) => {
					const trimmed = value.trim();
					this.host.settings.embeddingModel = trimmed;
					this.host.settings.embeddingModels = {
						...this.host.settings.embeddingModels,
						[activeEmb]: trimmed,
					};
					await this.host.saveSettings();
				});
			});
	}

	private addUnifiedApiKeySetting(
		containerEl: HTMLElement,
		provider: Exclude<LlmProviderId, 'ollama'>,
	): void {
		const lang = this.host.settings.uiLanguage;
		new Setting(containerEl)
			.setName(t(lang, 'settingsApiKeyName'))
			.setDesc(
				formatMessage(t(lang, 'settingsApiKeyDesc'), {
					provider: PROVIDER_LABELS[provider],
				}),
			)
			.addText((text) => {
				text.inputEl.type = 'password';
				text.setPlaceholder(t(lang, 'settingsApiKeyPlaceholder'))
					.setValue(this.host.settings.apiKeys[provider] ?? '')
					.onChange(async (value) => {
						this.host.settings.apiKeys = {
							...this.host.settings.apiKeys,
							[provider]: value.trim(),
						};
						await this.host.saveSettings();
					});
			});
	}

	private async refreshOllamaModels(): Promise<void> {
		const lang = this.host.settings.uiLanguage;
		try {
			const models = await fetchOllamaModels(this.host.settings.ollamaUrl);
			this.detectedOllamaModels = models;
			new Notice(
				formatMessage(t(lang, 'settingsModelsLoadedNotice'), {
					count: models.length,
				}),
			);
			this.renderProviderSpecificSettings();
		} catch (error) {
			new Notice(
				formatLlmError(error, lang, 'ollama', {
					ollamaUrl: this.host.settings.ollamaUrl,
				}),
			);
		}
	}
}
