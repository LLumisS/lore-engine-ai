import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EntityPool, trimChatHistory } from '../src/core/entityPool';
import type { GraphNode } from '../src/types';

function loadMiniVaultNodes(): GraphNode[] {
	const currentDir = dirname(fileURLToPath(import.meta.url));
	const raw = readFileSync(
		resolve(currentDir, 'fixtures/mini-vault.json'),
		'utf8',
	);
	return (JSON.parse(raw) as { nodes: GraphNode[] }).nodes;
}

describe('trimChatHistory', () => {
	it('handles empty array, odd message counts, and exact pair boundaries', () => {
		expect(trimChatHistory([], 5)).toEqual([]);

		// Odd count within limit keeps all messages in order
		const oddWithin = [
			{ role: 'user' as const, content: 'u1' },
			{ role: 'assistant' as const, content: 'a1' },
			{ role: 'user' as const, content: 'u2' },
		];
		expect(trimChatHistory(oddWithin, 2)).toEqual(oddWithin);

		// Odd count over limit slices cleanly to the last maxTurns * 2 messages
		const oddOver = [
			{ role: 'user' as const, content: 'u1' },
			{ role: 'assistant' as const, content: 'a1' },
			{ role: 'user' as const, content: 'u2' },
			{ role: 'assistant' as const, content: 'a2' },
			{ role: 'user' as const, content: 'u3' },
		];
		expect(trimChatHistory(oddOver, 2)).toEqual([
			{ role: 'assistant', content: 'a1' },
			{ role: 'user', content: 'u2' },
			{ role: 'assistant', content: 'a2' },
			{ role: 'user', content: 'u3' },
		]);

		// Exact pair boundary (4 messages for maxTurns = 2)
		const exactPair = [
			{ role: 'user' as const, content: 'u1' },
			{ role: 'assistant' as const, content: 'a1' },
			{ role: 'user' as const, content: 'u2' },
			{ role: 'assistant' as const, content: 'a2' },
		];
		expect(trimChatHistory(exactPair, 2)).toEqual(exactPair);
		expect(trimChatHistory(exactPair, 1)).toEqual([
			{ role: 'user', content: 'u2' },
			{ role: 'assistant', content: 'a2' },
		]);
		expect(trimChatHistory(exactPair, 0)).toEqual([]);
	});
});

describe('EntityPool (LRU active & dormant memory)', () => {
	const nodes = loadMiniVaultNodes();
	const baronId = 'World/NPC/Baron Keld.md';
	const oakhavenId = 'World/Locations/Oakhaven.md';
	const towerId = 'World/Locations/Swamp Tower.md';

	it('evicts least-recently-used entities to dormant and wakes them on re-mention', () => {
		const pool = new EntityPool(2);

		pool.updateFromMessage({
			message: 'Що відомо про Барона Келда?',
			nodes,
		});
		expect(pool.getActiveIds()).toEqual([baronId]);

		pool.updateFromMessage({
			message: 'Як справи в Окхейвені?',
			nodes,
		});
		expect(pool.getActiveIds()).toEqual([oakhavenId, baronId]);
		expect(pool.getDormantIds()).toEqual([]);

		// Topic shift to Swamp Tower evicts Baron Keld into dormant
		pool.updateFromMessage({
			message: 'Що відбувається біля Болотяної вежі?',
			nodes,
		});
		expect(pool.getActiveIds()).toEqual([towerId, oakhavenId]);
		expect(pool.getDormantIds()).toEqual([baronId]);

		// Re-mentioning Baron Keld wakes him from dormant and evicts Oakhaven
		pool.updateFromMessage({
			message: 'А як Барон Келд зреагує на це?',
			nodes,
		});
		expect(pool.getActiveIds()).toEqual([baronId, towerId]);
		expect(pool.getDormantIds()).toContain(oakhavenId);
	});

	it('keeps active pool unchanged on pronoun/anaphoric queries with no entity names', () => {
		const pool = new EntityPool(3, {
			activeIds: [baronId, oakhavenId],
			dormantIds: [],
		});

		pool.updateFromMessage({
			message: 'А що він відповість на це?',
			nodes,
		});
		expect(pool.getActiveIds()).toEqual([baronId, oakhavenId]);
	});

	it('allows manually removed entity to return to pool when re-mentioned', () => {
		const pool = new EntityPool(3);
		pool.updateFromMessage({
			message: 'Розкажи про Барона Келда і Окхейвен.',
			nodes,
		});
		expect(pool.getActiveIds()).toContain(baronId);

		expect(pool.removeEntity(baronId)).toBe(true);
		expect(pool.getActiveIds()).not.toContain(baronId);
		expect(pool.getDormantIds()).not.toContain(baronId);

		// Re-mentioning Baron Keld brings him right back into the active pool
		pool.updateFromMessage({
			message: 'Повернемося до Барона Келда.',
			nodes,
		});
		expect(pool.getActiveIds()[0]).toBe(baronId);
	});

	it('prunes deleted notes and migrates IDs on rename', () => {
		const pool = new EntityPool(2, {
			activeIds: [baronId, oakhavenId],
			dormantIds: [towerId],
		});

		const newBaronId = 'World/NPC/Lord Keld.md';
		expect(pool.renameNode(baronId, newBaronId)).toBe(true);
		expect(pool.getActiveIds()).toEqual([newBaronId, oakhavenId]);

		const valid = new Set([newBaronId, towerId]);
		expect(pool.pruneDeletedNodes(valid)).toBe(true);
		expect(pool.getActiveIds()).toEqual([newBaronId]);
		expect(pool.getDormantIds()).toEqual([towerId]);
	});
});
