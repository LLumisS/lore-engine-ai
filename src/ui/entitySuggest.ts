import { AbstractInputSuggest, type App } from 'obsidian';
import { normalizeText } from '../core/statusRules';
import type { GraphNode } from '../types';

const MAX_ENTITY_SUGGESTIONS = 25;

export interface EntityNodeSuggestOptions {
	app: App;
	inputEl: HTMLInputElement;
	nodes: GraphNode[];
	multiComma?: boolean;
	onPick: (node: GraphNode, nextInputValue: string) => void;
}

/**
 * Autocomplete popup for campaign entity notes (`GraphNode`) in single-entity
 * or comma-separated subject inputs.
 */
export class EntityNodeSuggest extends AbstractInputSuggest<GraphNode> {
	private readonly eligibleNodes: GraphNode[];
	private readonly multiComma: boolean;
	private readonly onPick: (node: GraphNode, nextInputValue: string) => void;

	constructor(options: EntityNodeSuggestOptions) {
		super(options.app, options.inputEl);
		this.multiComma = options.multiComma ?? false;
		this.onPick = options.onPick;
		this.limit = MAX_ENTITY_SUGGESTIONS;
		this.eligibleNodes = options.nodes
			.filter(
				(n) =>
					n.type !== 'SESSION_LOG' &&
					n.type !== 'META' &&
					n.metadata?.ai_ignore !== true,
			)
			.slice()
			.sort((a, b) => a.title.localeCompare(b.title));
	}

	private parseInputContext(rawInput: string): {
		priorTokens: string[];
		priorNormalized: Set<string>;
		activeTerm: string;
	} {
		if (!this.multiComma) {
			return {
				priorTokens: [],
				priorNormalized: new Set(),
				activeTerm: rawInput.trim().toLowerCase(),
			};
		}

		const lastCommaIdx = rawInput.lastIndexOf(',');
		if (lastCommaIdx < 0) {
			return {
				priorTokens: [],
				priorNormalized: new Set(),
				activeTerm: rawInput.trim().toLowerCase(),
			};
		}

		const priorTokens = rawInput
			.slice(0, lastCommaIdx)
			.split(',')
			.map((token) => token.trim())
			.filter((token) => token.length > 0);
		const priorNormalized = new Set(
			priorTokens.map((token) => normalizeText(token)),
		);
		const activeTerm = rawInput.slice(lastCommaIdx + 1).trim().toLowerCase();

		return { priorTokens, priorNormalized, activeTerm };
	}

	protected getSuggestions(query: string): GraphNode[] {
		const { priorNormalized, activeTerm } = this.parseInputContext(query);
		const available = this.multiComma
			? this.eligibleNodes.filter(
					(node) => !priorNormalized.has(normalizeText(node.title)),
				)
			: this.eligibleNodes;

		if (!activeTerm) {
			return available.slice(0, MAX_ENTITY_SUGGESTIONS);
		}

		const prefixMatches: GraphNode[] = [];
		const substringMatches: GraphNode[] = [];

		for (const node of available) {
			const lowerTitle = node.title.toLowerCase();
			const lowerAliases = node.aliases.map((a) => a.toLowerCase());
			const lowerPath = node.id.toLowerCase();

			const isPrefix =
				lowerTitle.startsWith(activeTerm) ||
				lowerAliases.some((a) => a.startsWith(activeTerm));
			if (isPrefix) {
				prefixMatches.push(node);
				continue;
			}

			const isSubstring =
				lowerTitle.includes(activeTerm) ||
				lowerAliases.some((a) => a.includes(activeTerm)) ||
				lowerPath.includes(activeTerm);
			if (isSubstring) {
				substringMatches.push(node);
			}
		}

		return [...prefixMatches, ...substringMatches].slice(
			0,
			MAX_ENTITY_SUGGESTIONS,
		);
	}

	renderSuggestion(node: GraphNode, el: HTMLElement): void {
		el.addClass('lore-suggest-item');
		const mainRow = el.createDiv({ cls: 'lore-suggest-main' });
		mainRow.createSpan({ cls: 'lore-suggest-title', text: node.title });
		mainRow.createSpan({
			cls: 'lore-suggest-type',
			text: `[${node.type}]`,
		});

		const aliasSuffix =
			node.aliases.length > 0
				? ` · ${node.aliases.slice(0, 2).join(', ')}`
				: '';
		el.createDiv({
			cls: 'lore-suggest-meta',
			text: `${node.id}${aliasSuffix}`,
		});
	}

	selectSuggestion(node: GraphNode, _evt: MouseEvent | KeyboardEvent): void {
		const currentValue = this.getValue();
		let nextValue = node.title;

		if (this.multiComma) {
			const { priorTokens } = this.parseInputContext(currentValue);
			nextValue = [...priorTokens, node.title].join(', ');
		}

		this.setValue(nextValue);
		this.onPick(node, nextValue);
		this.close();
	}
}
