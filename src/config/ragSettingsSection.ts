import {
	AbstractInputSuggest,
	Modal,
	Notice,
	Setting,
	TFile,
	type App,
	type TextComponent,
} from 'obsidian';
import { t, type TranslationKey } from '../i18n';
import { DEFAULT_SCORING_WEIGHTS } from '../settings';
import type { ScoringWeights, UiLanguage } from '../types';
import type { LoreEnginePluginHost } from './llmModals';

class VaultMarkdownSuggest extends AbstractInputSuggest<TFile> {
	private readonly onPick: (path: string) => void;

	constructor(
		app: App,
		inputEl: HTMLInputElement,
		onPick: (path: string) => void,
	) {
		super(app, inputEl);
		this.onPick = onPick;
		this.limit = 40;
	}

	protected getSuggestions(query: string): TFile[] {
		const files = this.app.vault
			.getMarkdownFiles()
			.slice()
			.sort((a, b) => a.path.localeCompare(b.path));
		const q = query.trim().toLowerCase();
		if (!q) {
			return files.slice(0, 40);
		}
		const prefix: TFile[] = [];
		const contains: TFile[] = [];
		for (const file of files) {
			const lowerPath = file.path.toLowerCase();
			const lowerTitle = file.basename.toLowerCase();
			if (lowerPath.startsWith(q) || lowerTitle.startsWith(q)) {
				prefix.push(file);
			} else if (lowerPath.includes(q)) {
				contains.push(file);
			}
		}
		return [...prefix, ...contains].slice(0, 40);
	}

	renderSuggestion(file: TFile, el: HTMLElement): void {
		el.setText(file.path);
	}

	selectSuggestion(file: TFile, _evt: MouseEvent | KeyboardEvent): void {
		this.setValue(file.path);
		this.onPick(file.path);
		this.close();
	}
}

class VaultMarkdownPickerModal extends Modal {
	private readonly lang: UiLanguage;
	private readonly onPick: (path: string) => void;
	private query = '';
	private listEl: HTMLElement | null = null;

	constructor(app: App, lang: UiLanguage, onPick: (path: string) => void) {
		super(app);
		this.lang = lang;
		this.onPick = onPick;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass('lore-modal');

		new Setting(contentEl)
			.setName(t(this.lang, 'mechanicsPickerTitle'))
			.setHeading();

		new Setting(contentEl)
			.addText((text) => {
				text.inputEl.addClass('lore-input-wide');
				text.setPlaceholder(
					t(this.lang, 'mechanicsPickerSearchPlaceholder'),
				).onChange((value) => {
					this.query = value.trim().toLowerCase();
					this.renderFiles();
				});
			})
			.addButton((btn) => {
				btn.setButtonText(t(this.lang, 'mechanicsPickerClearBtn')).onClick(
					() => {
						this.onPick('');
						this.close();
					},
				);
			});

		this.listEl = contentEl.createDiv({ cls: 'lore-folder-tree' });
		this.renderFiles();
	}

	private renderFiles(): void {
		if (!this.listEl) {
			return;
		}
		this.listEl.empty();

		const files = this.app.vault
			.getMarkdownFiles()
			.filter(
				(file) =>
					!this.query ||
					file.path.toLowerCase().includes(this.query) ||
					file.basename.toLowerCase().includes(this.query),
			)
			.sort((a, b) => a.path.localeCompare(b.path));

		if (files.length === 0) {
			this.listEl.createDiv({
				cls: 'lore-muted',
				text: t(this.lang, 'mechanicsPickerEmpty'),
			});
			return;
		}

		for (const file of files) {
			const rowBtn = this.listEl.createEl('button', {
				cls: 'lore-folder-item',
				type: 'button',
			});
			rowBtn.createSpan({ text: file.basename });
			rowBtn.createSpan({
				cls: 'lore-muted lore-folder-fullpath',
				text: file.path,
			});
			rowBtn.addEventListener('click', () => {
				this.onPick(file.path);
				this.close();
			});
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/**
 * Renders the mechanics rules note setting with vault autocomplete suggest
 * and an explorer picker modal.
 */
export function renderMechanicsPromptSetting(
	containerEl: HTMLElement,
	host: LoreEnginePluginHost,
): void {
	const settings = host.settings;
	const lang = settings.uiLanguage;
	let textComp: TextComponent | null = null;

	const commitPath = async (rawPath: string): Promise<void> => {
		host.settings.mechanicsPromptPath = rawPath.trim();
		await host.saveSettings();
	};

	new Setting(containerEl)
		.setName(t(lang, 'settingsMechanicsPromptPathName'))
		.setDesc(t(lang, 'settingsMechanicsPromptPathDesc'))
		.addText((text) => {
			textComp = text;
			text.setPlaceholder('Meta/Rules.md')
				.setValue(settings.mechanicsPromptPath)
				.onChange((value) => {
					void commitPath(value);
				});
			new VaultMarkdownSuggest(host.app, text.inputEl, (pickedPath) => {
				void commitPath(pickedPath);
			});
		})
		.addButton((btn) => {
			btn.setButtonText(t(lang, 'settingsBrowseNoteBtn')).onClick(() => {
				new VaultMarkdownPickerModal(host.app, lang, (pickedPath) => {
					textComp?.setValue(pickedPath);
					void commitPath(pickedPath);
				}).open();
			});
		});
}

function addNumericSetting(params: {
	containerEl: HTMLElement;
	name: string;
	desc?: string;
	value: number;
	min: number;
	max: number;
	integerOnly: boolean;
	onCommit: (next: number) => Promise<void>;
}): void {
	new Setting(params.containerEl)
		.setName(params.name)
		.setDesc(params.desc ?? '')
		.addText((text) => {
			text.inputEl.type = 'number';
			text.inputEl.min = String(params.min);
			text.inputEl.max = String(params.max);
			text.inputEl.step = params.integerOnly ? '1' : '0.05';
			text.setValue(String(params.value)).onChange(async (raw) => {
				const parsed = params.integerOnly
					? Number.parseInt(raw, 10)
					: Number.parseFloat(raw);
				if (!Number.isFinite(parsed)) {
					return;
				}
				const clamped = Math.min(params.max, Math.max(params.min, parsed));
				await params.onCommit(clamped);
			});
		});
}

const WEIGHT_FIELDS: ReadonlyArray<{
	key: keyof ScoringWeights;
	labelKey: TranslationKey;
}> = [
	{ key: 'semantic', labelKey: 'settingsWeightSemanticName' },
	{ key: 'proximity', labelKey: 'settingsWeightProximityName' },
	{ key: 'typeBoost', labelKey: 'settingsWeightTypeBoostName' },
	{ key: 'degree', labelKey: 'settingsWeightDegreeName' },
	{ key: 'recency', labelKey: 'settingsWeightRecencyName' },
];

/**
 * Renders advanced context budget, memory pool, scoring weights, and ablation
 * experiment settings inside the collapsible Advanced settings container.
 */
export function renderRagAndExperimentSettings(
	containerEl: HTMLElement,
	host: LoreEnginePluginHost,
	refreshDisplay: () => void,
): void {
	const settings = host.settings;
	const lang = settings.uiLanguage;

	new Setting(containerEl)
		.setName(t(lang, 'settingsHeadingContext'))
		.setHeading();

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsTokenBudgetDeepName'),
		desc: t(lang, 'settingsTokenBudgetDeepDesc'),
		value: settings.tokenBudgetDeep,
		min: 500,
		max: 200000,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.tokenBudgetDeep = next;
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsTokenBudgetLightName'),
		desc: t(lang, 'settingsTokenBudgetLightDesc'),
		value: settings.tokenBudgetLight,
		min: 300,
		max: 100000,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.tokenBudgetLight = next;
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsContextWindowName'),
		desc: t(lang, 'settingsContextWindowDesc'),
		value: settings.contextWindowTokens,
		min: 2000,
		max: 2000000,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.contextWindowTokens = next;
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsEventsShareName'),
		desc: t(lang, 'settingsEventsShareDesc'),
		value: settings.eventsBudgetShare,
		min: 0.1,
		max: 0.8,
		integerOnly: false,
		onCommit: async (next) => {
			host.settings.eventsBudgetShare = Number(next.toFixed(2));
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsFirstHopMaxName'),
		desc: t(lang, 'settingsFirstHopMaxDesc'),
		value: settings.firstHopMaxCandidates,
		min: 1,
		max: 30,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.firstHopMaxCandidates = next;
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsHistoryTurnsName'),
		desc: t(lang, 'settingsHistoryTurnsDesc'),
		value: settings.historyTurns,
		min: 1,
		max: 20,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.historyTurns = next;
			await host.saveSettings();
		},
	});

	addNumericSetting({
		containerEl,
		name: t(lang, 'settingsEntityPoolSizeName'),
		desc: t(lang, 'settingsEntityPoolSizeDesc'),
		value: settings.entityPoolSize,
		min: 1,
		max: 10,
		integerOnly: true,
		onCommit: async (next) => {
			host.settings.entityPoolSize = next;
			await host.saveSettings();
		},
	});

	new Setting(containerEl)
		.setName(t(lang, 'settingsHeadingWeights'))
		.setHeading();

	for (const field of WEIGHT_FIELDS) {
		addNumericSetting({
			containerEl,
			name: t(lang, field.labelKey),
			value: settings.scoringWeights[field.key],
			min: 0,
			max: 5,
			integerOnly: false,
			onCommit: async (next) => {
				host.settings.scoringWeights = {
					...host.settings.scoringWeights,
					[field.key]: Number(next.toFixed(3)),
				};
				await host.saveSettings();
			},
		});
	}

	new Setting(containerEl).addButton((btn) => {
		btn.setButtonText(t(lang, 'settingsResetWeightsBtn')).onClick(
			async () => {
				host.settings.scoringWeights = { ...DEFAULT_SCORING_WEIGHTS };
				await host.saveSettings();
				new Notice(t(lang, 'settingsWeightsResetNotice'));
				refreshDisplay();
			},
		);
	});

	new Setting(containerEl)
		.setName(t(lang, 'settingsHeadingExperiments'))
		.setHeading();

	new Setting(containerEl)
		.setName(t(lang, 'settingsExpDisableGraphName'))
		.setDesc(t(lang, 'settingsExpDisableGraphDesc'))
		.addToggle((toggle) => {
			toggle
				.setValue(settings.experiment.disableGraphTraversal)
				.onChange(async (val) => {
					host.settings.experiment = {
						...host.settings.experiment,
						disableGraphTraversal: val,
					};
					await host.saveSettings();
				});
		});

	new Setting(containerEl)
		.setName(t(lang, 'settingsExpDisableTemporalName'))
		.setDesc(t(lang, 'settingsExpDisableTemporalDesc'))
		.addToggle((toggle) => {
			toggle
				.setValue(settings.experiment.disableTemporalStratification)
				.onChange(async (val) => {
					host.settings.experiment = {
						...host.settings.experiment,
						disableTemporalStratification: val,
					};
					await host.saveSettings();
				});
		});

	new Setting(containerEl)
		.setName(t(lang, 'settingsExpDisableTypeName'))
		.setDesc(t(lang, 'settingsExpDisableTypeDesc'))
		.addToggle((toggle) => {
			toggle
				.setValue(settings.experiment.disableTypePriority)
				.onChange(async (val) => {
					host.settings.experiment = {
						...host.settings.experiment,
						disableTypePriority: val,
					};
					await host.saveSettings();
				});
		});

	new Setting(containerEl)
		.setName(t(lang, 'settingsExpLogTracesName'))
		.setDesc(t(lang, 'settingsExpLogTracesDesc'))
		.addToggle((toggle) => {
			toggle
				.setValue(settings.experiment.logRetrievalTraces)
				.onChange(async (val) => {
					host.settings.experiment = {
						...host.settings.experiment,
						logRetrievalTraces: val,
					};
					await host.saveSettings();
				});
		});
}
