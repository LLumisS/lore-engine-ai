import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
	detectEntityMentionsInText,
	matchEntityName,
	resolveSubjects,
} from '../src/core/entityMatcher';
import {
	getVerifiedEventsForNode,
	resolveEffectiveState,
} from '../src/core/stateResolver';
import type { GraphNode, SessionEvent } from '../src/types';

interface MiniVaultFixture {
	nodes: GraphNode[];
	events: SessionEvent[];
}

function loadMiniVault(): MiniVaultFixture {
	const currentDir = dirname(fileURLToPath(import.meta.url));
	const raw = readFileSync(
		resolve(currentDir, 'fixtures/mini-vault.json'),
		'utf8',
	);
	return JSON.parse(raw) as MiniVaultFixture;
}

describe('entityMatcher', () => {
	const fixture = loadMiniVault();

	it('resolves exact titles, aliases, and inflected Ukrainian case forms', () => {
		expect(matchEntityName('Барон Келд', fixture.nodes).id).toBe(
			'World/NPC/Baron Keld.md',
		);
		expect(matchEntityName('Барона Келда', fixture.nodes).id).toBe(
			'World/NPC/Baron Keld.md',
		);
		expect(matchEntityName('Барону Келду', fixture.nodes).id).toBe(
			'World/NPC/Baron Keld.md',
		);
		expect(matchEntityName('Окхейвені', fixture.nodes).id).toBe(
			'World/Locations/Oakhaven.md',
		);
		expect(matchEntityName('Болотяної вежі', fixture.nodes).id).toBe(
			'World/Locations/Swamp Tower.md',
		);
	});

	it('flags ambiguous candidates instead of silently picking one', () => {
		const similarNodes: GraphNode[] = [
			{
				...fixture.nodes[0]!,
				id: 'NPC/Guard North.md',
				title: 'Вартовий Півночі',
				aliases: ['Вартовий'],
			},
			{
				...fixture.nodes[1]!,
				id: 'NPC/Guard South.md',
				title: 'Вартовий Півдня',
				aliases: ['Вартовий'],
			},
		];

		const res = matchEntityName('Вартовий', similarNodes);
		expect(res.id).toBeNull();
		expect(res.ambiguous).toBe(true);
		expect(res.candidates).toHaveLength(2);
	});

	it('never fuzzy-matches short names <= 3 chars and tracks unresolved subjects', () => {
		const shortNodes: GraphNode[] = [
			{
				...fixture.nodes[0]!,
				id: 'NPC/Tor.md',
				title: 'Тор',
				aliases: [],
			},
		];
		expect(matchEntityName('Тон', shortNodes).id).toBeNull();

		const resolved = resolveSubjects(
			['Барона Келда', 'Невідомий Асасин'],
			fixture.nodes,
		);
		expect(resolved.subjectIds).toEqual(['World/NPC/Baron Keld.md']);
		expect(resolved.unresolvedSubjects).toEqual(['Невідомий Асасин']);
	});

	it('strips outer single quotes in entity titles while preserving internal apostrophes', () => {
		const quotedShop: GraphNode = {
			...fixture.nodes[0]!,
			id: "World/Locations/Магазин 'Лисы'.md",
			title: "Магазин 'Лисы'",
			aliases: [],
			type: 'LOCATION',
		};
		const apostropheTower: GraphNode = {
			...fixture.nodes[0]!,
			id: "World/Locations/Кам'яна вежа.md",
			title: "Кам'яна вежа",
			aliases: [],
			type: 'LOCATION',
		};
		const nodes = [quotedShop, apostropheTower];

		expect(
			detectEntityMentionsInText(
				'С Магазином Лисы все в порядке? Ассортимент чем может похвастаться?',
				nodes,
			),
		).toEqual(["World/Locations/Магазин 'Лисы'.md"]);

		expect(
			detectEntityMentionsInText(
				"Зустріч призначили біля Кам'яної вежі на світанку.",
				nodes,
			),
		).toEqual(["World/Locations/Кам'яна вежа.md"]);
	});
});

describe('stateResolver', () => {
	const fixture = loadMiniVault();

	it('overrides static ACTIVE tag with verified TERMINATED session event', () => {
		const baron = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Baron Keld.md',
		)!;
		expect(baron.staticState.statusType).toBe('ACTIVE');

		const effective = resolveEffectiveState(baron, fixture.events);
		expect(effective.statusType).toBe('TERMINATED');
		expect(effective.statusNote).toBe('вбитий під час заколоту');
		expect(effective.sessionUpdated).toBe(2);
		expect(effective.source).toBe('EVENT');
	});

	it('ignores unverified events and selects highest sessionId among verified events', () => {
		const baron = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Baron Keld.md',
		)!;
		const events: SessionEvent[] = [
			...fixture.events,
			{
				id: 'evt-s3-unverified',
				sessionId: 3,
				sourceNoteId: 'Sessions/Session 3.md',
				subjects: ['Барон Келд'],
				subjectIds: ['World/NPC/Baron Keld.md'],
				action: 'воскресіння',
				details: 'Непідтверджене припущення про повернення Келда.',
				stateChanges: [
					{
						subject: 'Барон Келд',
						subjectId: 'World/NPC/Baron Keld.md',
						newStatusType: 'ACTIVE',
						newStatusNote: 'воскрес',
					},
				],
				userVerified: false,
				createdAt: 1700000900,
			},
		];

		// Unverified session 3 event must be ignored -> session 2 TERMINATED still wins
		expect(resolveEffectiveState(baron, events).statusType).toBe(
			'TERMINATED',
		);

		// When session 4 verified event exists, session 4 wins over session 2
		events.push({
			...events[1]!,
			id: 'evt-s4-verified',
			sessionId: 4,
			userVerified: true,
		});
		const afterS4 = resolveEffectiveState(baron, events);
		expect(afterS4.statusType).toBe('ACTIVE');
		expect(afterS4.sessionUpdated).toBe(4);
	});

	it('falls back to staticState or UNKNOWN and returns sorted verified events', () => {
		const vorn = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Archivist Vorn.md',
		)!;
		const nika = fixture.nodes.find(
			(n) => n.id === 'World/NPC/Whisperer Nika.md',
		)!;

		expect(resolveEffectiveState(vorn, fixture.events).statusType).toBe(
			'INACTIVE',
		);
		expect(resolveEffectiveState(vorn, fixture.events).source).toBe('TAG');

		expect(resolveEffectiveState(nika, fixture.events).statusType).toBe(
			'UNKNOWN',
		);
		expect(resolveEffectiveState(nika, fixture.events).source).toBe(
			'DEFAULT',
		);

		expect(
			getVerifiedEventsForNode('World/NPC/Baron Keld.md', fixture.events),
		).toHaveLength(1);
	});

	it('resolves strictly by StateChange.subjectId even across title changes or ambiguous names', () => {
		const baseNode = fixture.nodes[0]!;
		const guardNorth: GraphNode = {
			...baseNode,
			id: 'World/NPC/Guard North.md',
			title: 'Вартовий Півночі',
			aliases: ['Вартовий'],
			staticState: {
				statusType: 'ACTIVE',
				statusNote: 'на посту',
				sessionUpdated: null,
				source: 'TAG',
			},
		};
		const guardSouth: GraphNode = {
			...baseNode,
			id: 'World/NPC/Guard South.md',
			title: 'Вартовий Півдня',
			aliases: ['Вартовий'],
			staticState: {
				statusType: 'ACTIVE',
				statusNote: 'на брамі',
				sessionUpdated: null,
				source: 'TAG',
			},
		};

		const events: SessionEvent[] = [
			{
				id: 'evt-guard-direct-id',
				sessionId: 5,
				sourceNoteId: 'Sessions/Session 5.md',
				subjects: ['Вартовий'],
				subjectIds: [
					'World/NPC/Guard North.md',
					'World/NPC/Guard South.md',
				],
				action: 'поранення',
				details: 'Один із вартових вибув зі строю.',
				stateChanges: [
					{
						subject: 'Стара назва до перейменування',
						subjectId: 'World/NPC/Guard North.md',
						newStatusType: 'INACTIVE',
						newStatusNote: 'важко поранений',
					},
				],
				userVerified: true,
				createdAt: 1700001200,
			},
			{
				id: 'evt-no-subject-id',
				sessionId: 6,
				sourceNoteId: 'Sessions/Session 6.md',
				subjects: ['Вартовий Півдня'],
				subjectIds: ['World/NPC/Guard South.md'],
				action: 'перевірка',
				details: 'Запис без subjectId не змінює стан напряму.',
				stateChanges: [
					{
						subject: 'Вартовий Півдня',
						newStatusType: 'TERMINATED',
						newStatusNote: 'без id',
					},
				],
				userVerified: true,
				createdAt: 1700001300,
			},
		];

		const northState = resolveEffectiveState(guardNorth, events);
		expect(northState.statusType).toBe('INACTIVE');
		expect(northState.statusNote).toBe('важко поранений');
		expect(northState.source).toBe('EVENT');

		const southState = resolveEffectiveState(guardSouth, events);
		expect(southState.statusType).toBe('ACTIVE');
		expect(southState.source).toBe('TAG');
	});
});
