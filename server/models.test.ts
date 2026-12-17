import { expect, test } from 'bun:test';
import { parseAgyModels, parseClaudeModels, parseOpencodeModels } from './models';

test('читает модели и доступные уровни из ответа Claude Code', () => {
  const output = JSON.stringify({type:'control_response', response:{subtype:'success', request_id:'models', response:{models:[
    {value:'default', displayName:'Default', resolvedModel:'claude-opus-5-5', supportedEffortLevels:['low','high']},
    {value:'opus', displayName:'Opus', resolvedModel:'claude-opus-5-5', supportedEffortLevels:['low','high']},
    {value:'sonnet', displayName:'Sonnet', resolvedModel:'claude-sonnet-5-5', supportedEffortLevels:['low']},
    {value:'legacy', displayName:'Legacy'},
  ]}}});
  expect(parseClaudeModels(output)).toEqual([
    {id:'claude-opus-5-5', aliases:['default', 'opus'], supportedReasoningEfforts:[{reasoningEffort:'low'}, {reasoningEffort:'high'}]},
    {id:'claude-sonnet-5-5', aliases:['sonnet'], supportedReasoningEfforts:[{reasoningEffort:'low'}]},
  ]);
  expect(() => parseClaudeModels('')).toThrow();
  expect(() => parseClaudeModels(JSON.stringify({type:'control_response', response:{subtype:'success',request_id:'models',response:{models:[]}}}))).toThrow();
  expect(() => parseClaudeModels(JSON.stringify({type:'control_response', response:{subtype:'success',request_id:'models',response:{models:[{value:'legacy', displayName:'Legacy'}]}}}))).toThrow();
});

test('Agy models: TSV и голые id, служебные строки и ошибки отбрасываются', () => {
  const output = 'Fetching available models...\n\ngemini-4-neon-high\tGemini 4 Neon (High)\n\n  gemini-4-neon-medium   Gemini 4 Neon (Medium)  \nclaude-sonnet-5-5-max\tClaude Sonnet 5.5 (Max)\ngemini-4-neon-high\tDuplicate\nError: Please sign in to view available models.\n';
  expect(parseAgyModels(output)).toEqual([
    { id: 'gemini-4-neon-high', supportedReasoningEfforts: [] },
    { id: 'gemini-4-neon-medium', supportedReasoningEfforts: [] },
    { id: 'claude-sonnet-5-5-max', supportedReasoningEfforts: [] },
  ]);
  expect(() => parseAgyModels('')).toThrow('Antigravity CLI не вернул список моделей');
  expect(() => parseAgyModels('Error: Please sign in to view available models.\n')).toThrow();
});

test('уровни effort у моделей OpenCode разные, default не уровень', () => {
  expect(parseOpencodeModels(
    ['pag/beam-free', 'pag/deepseek-v4-pro', 'pag/unknown'],
    { 'pag/beam-free': ['low', 'medium', 'high', 'xhigh', 'max', 'default'], 'pag/deepseek-v4-pro': ['high', 'max', 'default'] },
  )).toEqual([
    { id: 'pag/beam-free', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] },
    { id: 'pag/deepseek-v4-pro', supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'max' }] },
    { id: 'pag/unknown', supportedReasoningEfforts: [] },
  ]);
});
