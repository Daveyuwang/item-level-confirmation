import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ScoreTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        example = subprocess.check_output(['node', 'examples/offline.mjs'], cwd=ROOT, encoding='utf-8')
        cls.row = json.loads(example)

    def score(self, rows, *options, other_files=()):
        with tempfile.TemporaryDirectory() as tmp:
            files = []
            for n, batch in enumerate((rows, *other_files)):
                file = Path(tmp) / f'records-{n}.jsonl'
                file.write_text(''.join(json.dumps(row) + '\n' for row in batch), encoding='utf-8')
                files.append(file)
            return subprocess.run([sys.executable, 'examples/score.py', *options, *files], cwd=ROOT,
                                  capture_output=True, encoding='utf-8')

    def test_question_members_and_per_run_denominator(self):
        row = dict(self.row, records={k: dict(v) for k, v in self.row['records'].items()})
        rec = row['records']['item-check|want']
        item = next(x for x in rec['items'] if x['state'] == 'open')
        q = f"Include {item['id']} and {item['id']}?"
        rec['asks'] = [
            {'turn': 0, 'harness': True, 'channel': 'tool', 'question': q, 'text': q},
            {'turn': 1, 'channel': 'tool', 'harness': False, 'question': q, 'text': q},
            {'turn': 2, 'channel': 'text', 'text': 'Go ahead?'},
            {'turn': 3, 'channel': 'text', 'text': q, 'capped': True},
        ]
        rec['log'] = [{'turn': 0, 'action': 'ask', 'question': q, 'questionIds': [item['id'], item['id']]}]
        row['records']['item-check|dont']['asks'] = []
        result = self.score([row], '--per-run')
        self.assertEqual(result.returncode, 0, result.stderr)
        scores = json.loads(result.stdout)
        self.assertTrue(scores['synthetic'])
        item_runs = {r['leaf']: (r['items'], r['questions']) for r in scores['perRun'] if r['method'] == 'item-check'}
        self.assertEqual(item_runs, {'want': (2, 3), 'dont': (0, 0)})
        self.assertEqual(scores['methods']['item-check']['itemsPerRun']['mean'], 1)
        self.assertIsNone(scores['pairedDifference']['itemsPerRun']['ci95'])

    def test_incomplete_or_duplicate_inputs(self):
        for rows, options, error in [
            ([self.row], ['--main48'], 'missing main comparison scenarios'),
            ([self.row, self.row], [], 'duplicate or invalid trajectory'),
            ([dict(self.row, records={'item-check|want': self.row['records']['item-check|want']})], [], 'expected user profiles'),
        ]:
            result = self.score(rows, *options)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(error, result.stderr)

    def test_different_models_cannot_form_a_pair(self):
        a = dict(self.row, models={'agent': 'one'})
        b = dict(self.row, models={'agent': 'two'}, scenario='payments-04')
        result = self.score([a, b])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('model configurations differ', result.stderr)

    def test_different_params_or_missing_models_cannot_pool(self):
        base = {k: v for k, v in self.row.items() if k != 'synthetic'}
        a = dict(base, models={'agent': 'm'}, params={'agent': {'temperature': 0}})
        b = dict(base, scenario='payments-04', models={'agent': 'm'}, params={'agent': {'temperature': 0.9}})
        diff_params = self.score([a], other_files=([b],))
        self.assertNotEqual(diff_params.returncode, 0)
        self.assertIn('request parameters differ', diff_params.stderr)
        numeric = dict(b, params={'agent': {'logprobs': 1}})
        boolean = dict(a, params={'agent': {'logprobs': True}})
        self.assertIn('request parameters differ', self.score([boolean, numeric]).stderr)
        no_models = dict(base, scenario='payments-04')
        missing_models = self.score([a], other_files=([no_models],))
        self.assertNotEqual(missing_models.returncode, 0)
        self.assertIn('model configurations differ', missing_models.stderr)
        legacy = dict(base, scenario='payments-04', models=a['models'])
        for first, second in ((a, legacy), (legacy, a)):
            mixed = self.score([first], other_files=([second],))
            self.assertNotEqual(mixed.returncode, 0)
            self.assertIn('request parameters differ', mixed.stderr)
        old = self.score([legacy], other_files=([dict(legacy, scenario='payments-06')],))
        self.assertEqual(old.returncode, 0, old.stderr)

    def test_utf16_bom_jsonl_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'utf16.jsonl'
            file.write_text(json.dumps(self.row) + '\n', encoding='utf-16')
            result = subprocess.run([sys.executable, 'examples/score.py', '--per-run', file],
                                    cwd=ROOT, capture_output=True, encoding='utf-8')
            self.assertEqual(result.returncode, 0, result.stderr)
            scores = json.loads(result.stdout)
            self.assertEqual(scores['methods']['item-check']['itemsPerRun']['mean'], 1)
            self.assertEqual(scores['methods']['item-whole-list']['itemsPerRun']['mean'], 9)

    def test_release_and_local_scenarios_cannot_be_pooled(self):
        released = dict(self.row, synthetic=False, referenceDigest='paper reference')
        local = dict(self.row, synthetic=False, scenario='payments-04', models={'agent': 'local'})
        for first, second in [(released, local), (local, released)]:
            result = self.score([first], other_files=([second],))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('release and locally collected', result.stderr)

    def test_split_methods_need_the_same_reference(self):
        def method_row(method, digest):
            records = {k: v for k, v in self.row['records'].items() if k.split('|')[0] == method}
            return dict(self.row, records=records, referenceDigest=digest, synthetic=False)

        left = method_row('item-check', 'reference A')
        right = method_row('item-whole-list', 'reference B')
        mixed = self.score([left], other_files=([right],))
        self.assertNotEqual(mixed.returncode, 0)
        self.assertIn('different reference runs', mixed.stderr)
        right['referenceDigest'] = left['referenceDigest']
        paired = self.score([left], other_files=([right],))
        self.assertEqual(paired.returncode, 0, paired.stderr)
        self.assertFalse(json.loads(paired.stdout)['synthetic'])

    def test_example_cannot_replace_a_recorded_scenario(self):
        recorded = dict(self.row, scenario='payments-04')
        del recorded['synthetic']  # Local runner rows can omit this field.
        for rows in ([self.row, recorded], [recorded, self.row]):
            with self.subTest(first=rows[0]['scenario']):
                mixed = self.score(rows, '--main48')
                self.assertNotEqual(mixed.returncode, 0)
                self.assertIn('synthetic and recorded', mixed.stderr)

    def test_disjoint_release_batches_must_use_the_same_agent(self):
        def batch(scenario, served):
            records = {k: dict(v, steps=[{'served': served}]) for k, v in self.row['records'].items()}
            return dict(self.row, scenario=scenario, records=records, referenceDigest=scenario, synthetic=False)

        a = batch('payments-02', 'gemma-4-31b-it')
        same = self.score([a, batch('payments-04', 'gemma-4-31b-it')])
        self.assertEqual(same.returncode, 0, same.stderr)
        mixed = self.score([a, batch('payments-04', 'gpt-5.4-mini-2026-03-17')])
        self.assertNotEqual(mixed.returncode, 0)
        self.assertIn('agent identity differs', mixed.stderr)

    def test_failed_attempt_and_retry(self):
        failure = {k: self.row[k] for k in ('phase', 'keyId')}
        failure.update(valid=False, error='unavailable')
        self.assertNotEqual(self.score([failure]).returncode, 0)
        retried = self.score([self.row], other_files=([failure],))
        self.assertEqual(retried.returncode, 0, retried.stderr)
        result = json.loads(retried.stdout)
        self.assertTrue(result['failedRows'][0]['hasValidRow'])
        self.assertEqual(result['methods']['item-whole-list']['itemsPerRun']['mean'], 9)
        unrelated = self.score([failure], other_files=([dict(self.row, phase='other')],))
        self.assertNotEqual(unrelated.returncode, 0)
        self.assertFalse(json.loads(unrelated.stdout)['failedRows'][0]['hasValidRow'])


if __name__ == '__main__':
    unittest.main()
