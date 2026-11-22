import type { EntityPoolSnapshot, GraphNode } from '../types';
import { detectEntityMentionsInText } from './entityMatcher';

const MAX_DORMANT_ENTRIES = 30;
const MIN_POOL_SIZE = 1;
const MAX_POOL_SIZE = 10;

export interface ChatTurnMessage {
	role: 'user' | 'assistant';
	content: string;
}

/**
 * Keeps at most the latest `maxTurns` user+assistant pairs (`maxTurns * 2` messages),
 * handling empty arrays, odd counts, and exact pair boundaries deterministically.
 */
export function trimChatHistory<T extends ChatTurnMessage>(
	messages: readonly T[],
	maxTurns: number,
): T[] {
	if (!Number.isFinite(maxTurns) || maxTurns <= 0 || messages.length === 0) {
		return [];
	}

	const maxMessages = Math.floor(maxTurns) * 2;
	if (maxMessages <= 0) {
		return [];
	}
	if (messages.length <= maxMessages) {
		return messages.map((msg) => ({ ...msg }));
	}
	return messages.slice(messages.length - maxMessages).map((msg) => ({ ...msg }));
}

function clampPoolSize(rawSize: number): number {
	if (!Number.isFinite(rawSize)) {
		return 3;
	}
	return Math.min(MAX_POOL_SIZE, Math.max(MIN_POOL_SIZE, Math.floor(rawSize)));
}

function uniqueOrdered(ids: readonly string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const id of ids) {
		const clean = id.trim();
		if (clean && !seen.has(clean)) {
			seen.add(clean);
			result.push(clean);
		}
	}
	return result;
}

/**
 * Pure LRU active entity pool with dormant eviction/reactivation memory.
 * Index 0 in `activeIds` is the most recently mentioned entity.
 */
export class EntityPool {
	private maxActiveSize: number;
	private activeIds: string[] = [];
	private dormantIds: string[] = [];

	constructor(maxActiveSize = 3, snapshot?: EntityPoolSnapshot) {
		this.maxActiveSize = clampPoolSize(maxActiveSize);
		if (snapshot) {
			const cleanActive = uniqueOrdered(snapshot.activeIds ?? []);
			const activeSet = new Set(cleanActive);
			const cleanDormant = uniqueOrdered(snapshot.dormantIds ?? []).filter(
				(id) => !activeSet.has(id),
			);
			this.activeIds = cleanActive.slice(0, this.maxActiveSize);
			const overflow = cleanActive.slice(this.maxActiveSize);
			this.dormantIds = [...overflow, ...cleanDormant].slice(
				0,
				MAX_DORMANT_ENTRIES,
			);
		}
	}

	setMaxSize(maxActiveSize: number): void {
		this.maxActiveSize = clampPoolSize(maxActiveSize);
		this.enforceCapacity();
	}

	getActiveIds(): string[] {
		return [...this.activeIds];
	}

	getDormantIds(): string[] {
		return [...this.dormantIds];
	}

	private enforceCapacity(): void {
		while (this.activeIds.length > this.maxActiveSize) {
			const evicted = this.activeIds.pop();
			if (evicted) {
				this.dormantIds = [
					evicted,
					...this.dormantIds.filter((id) => id !== evicted),
				].slice(0, MAX_DORMANT_ENTRIES);
			}
		}
	}

	/**
	 * Moves mentioned entities to the front of `activeIds` (waking any dormant
	 * or previously removed entity) and evicts LRU overflow into `dormantIds`.
	 * When `mentionedIds` is empty (pronoun-only queries), leaves pool unchanged.
	 */
	touchEntities(mentionedIds: readonly string[]): boolean {
		const cleanMentions = uniqueOrdered(mentionedIds);
		if (cleanMentions.length === 0) {
			return false;
		}

		// Touch in reverse order so the first mentioned entity ends closest to front,
		// or preserve mention sequence at front while keeping remaining order intact.
		for (let i = cleanMentions.length - 1; i >= 0; i--) {
			const id = cleanMentions[i]!;
			this.dormantIds = this.dormantIds.filter((item) => item !== id);
			this.activeIds = [id, ...this.activeIds.filter((item) => item !== id)];
		}

		this.enforceCapacity();
		return true;
	}

	/**
	 * Updates the pool from a user message: runs lexical mention detection first,
	 * falling back to optional pre-thresholded vector candidate IDs only if no
	 * lexical entity mentions matched.
	 */
	updateFromMessage(params: {
		message: string;
		nodes: GraphNode[];
		vectorCandidateIds?: readonly string[];
	}): string[] {
		const lexicalMentions = detectEntityMentionsInText(
			params.message,
			params.nodes,
		);

		let resolvedMentions = lexicalMentions;
		if (
			resolvedMentions.length === 0 &&
			params.vectorCandidateIds &&
			params.vectorCandidateIds.length > 0
		) {
			const validById = new Set(
				params.nodes
					.filter(
						(n) =>
							n.type !== 'SESSION_LOG' &&
							n.type !== 'META' &&
							n.metadata?.ai_ignore !== true,
					)
					.map((n) => n.id),
			);
			resolvedMentions = uniqueOrdered(params.vectorCandidateIds)
				.filter((id) => validById.has(id))
				.slice(0, this.maxActiveSize);
		}

		this.touchEntities(resolvedMentions);
		return this.getActiveIds();
	}

	/**
	 * Removes a chip manually from both active and dormant lists.
	 * If mentioned again later in conversation, it can be re-added normally.
	 */
	removeEntity(nodeId: string): boolean {
		const before = this.activeIds.length + this.dormantIds.length;
		this.activeIds = this.activeIds.filter((id) => id !== nodeId);
		this.dormantIds = this.dormantIds.filter((id) => id !== nodeId);
		return this.activeIds.length + this.dormantIds.length !== before;
	}

	/**
	 * Drops deleted or ignored node IDs from both active and dormant pools.
	 */
	pruneDeletedNodes(validNodeIds: ReadonlySet<string>): boolean {
		const beforeActive = this.activeIds.length;
		const beforeDormant = this.dormantIds.length;
		this.activeIds = this.activeIds.filter((id) => validNodeIds.has(id));
		this.dormantIds = this.dormantIds.filter((id) => validNodeIds.has(id));
		return (
			this.activeIds.length !== beforeActive ||
			this.dormantIds.length !== beforeDormant
		);
	}

	/**
	 * Migrates a renamed note path across active and dormant pools without duplicates.
	 */
	renameNode(oldId: string, newId: string): boolean {
		if (oldId === newId) {
			return false;
		}
		const hasInActive = this.activeIds.includes(oldId);
		const hasInDormant = this.dormantIds.includes(oldId);
		if (!hasInActive && !hasInDormant) {
			return false;
		}

		this.activeIds = uniqueOrdered(
			this.activeIds.map((id) => (id === oldId ? newId : id)),
		);
		const activeSet = new Set(this.activeIds);
		this.dormantIds = uniqueOrdered(
			this.dormantIds.map((id) => (id === oldId ? newId : id)),
		).filter((id) => !activeSet.has(id));
		return true;
	}

	clear(): void {
		this.activeIds = [];
		this.dormantIds = [];
	}

	toSnapshot(): EntityPoolSnapshot {
		return {
			activeIds: [...this.activeIds],
			dormantIds: [...this.dormantIds],
		};
	}
}
