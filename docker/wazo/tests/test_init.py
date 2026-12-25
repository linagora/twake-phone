"""The files of Wazo written for a deployment (init.sh): `python3 -I -m unittest discover -s docker/wazo/tests`."""
import pathlib
import re
import subprocess
import tempfile
import unittest

WAZO = pathlib.Path(__file__).resolve().parents[1]
NAMES = ('DB', 'BUS', 'ARI', 'AMI', 'SYSCONFD_AMI', 'GATEWAY_AMI', 'GATEWAY_ORIGINATE', 'BOOTSTRAP')
PASSWORDS = {f'WAZO_{name}_PASSWORD': f'its-own_{name}.1' for name in NAMES}


class InitTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = pathlib.Path(tmp.name)

    def init(self, **env):
        return subprocess.run(['sh', WAZO / 'init.sh', self.out], env={'PATH': '/usr/bin:/bin', **PASSWORDS, **env}, capture_output=True, text=True)

    def read(self, name):
        return (self.out / name).read_text()

    def test_each_password_takes_the_place_of_the_development_one(self):
        run = self.init()
        self.assertEqual(run.returncode, 0, run.stderr)
        for path in self.out.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'dev-only', path.read_bytes(), path)
        self.assertIn('asterisk:its-own_DB.1@127.0.0.1:54330/', self.read('config/xivo-dao.yml'))
        self.assertIn('wazo:its-own_BUS.1@127.0.0.1:5672/', self.read('config/wazo-auth.yml'))
        self.assertIn('bootstrap_user_password: its-own_BOOTSTRAP.1\n', self.read('config/wazo-auth.yml'))
        self.assertIn('  password: its-own_AMI.1\n', self.read('config/wazo-amid.yml'))
        self.assertIn('  password: its-own_ARI.1\n', self.read('config/wazo-confd.yml'))
        for name in NAMES[:-1]:
            self.assertIn(f': "${{WAZO_{name}_PASSWORD:=its-own_{name}.1}}"\n', self.read('asterisk/entrypoint.sh'))
        self.assertTrue((self.out / 'asterisk/entrypoint.sh').stat().st_mode & 0o100)

    def test_only_what_the_gateway_calls_listens_off_the_loopback_and_only_when_told(self):
        listen = re.compile(r'^\s*listen(?:_address)?: (\S+)$', re.M)
        for address in (None, '0.0.0.0'):
            self.assertEqual(self.init(**({'WAZO_LISTEN_IP': address} if address else {})).returncode, 0)
            for service in ('auth', 'confd', 'calld', 'websocketd'):
                self.assertEqual(listen.findall(self.read(f'config/wazo-{service}.yml')), [address or '127.0.0.1'], service)
            for service in ('amid', 'confgend'):
                self.assertEqual(listen.findall(self.read(f'config/wazo-{service}.yml')), ['127.0.0.1'], service)

    def test_a_missing_or_unusable_password_stops_it(self):
        for value in ('', 'short', 'a' * 65, 'with space', 'a/b&c\\1xyz', 'two\nlines-of-it', 'twake-wazo-dev-only-db'):
            for name in PASSWORDS:
                with self.subTest(name=name, value=value):
                    run = self.init(**{name: value})
                    self.assertEqual(run.returncode, 1)
                    self.assertIn(name, run.stderr)
                    self.assertEqual(list(self.out.iterdir()), [])
        self.assertEqual(self.init(WAZO_LISTEN_IP='eth0').returncode, 1)


if __name__ == '__main__':
    unittest.main()
