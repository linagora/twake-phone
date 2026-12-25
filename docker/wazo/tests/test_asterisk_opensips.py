"""Whose requests Asterisk takes as OpenSIPS's: `python3 -I -m unittest discover -s docker/wazo/tests`."""
import pathlib
import re
import subprocess
import unittest

ENTRYPOINT = (pathlib.Path(__file__).resolve().parents[1] / 'asterisk/entrypoint.sh').read_text()
CHECKS = ENTRYPOINT[:ENTRYPOINT.index("# wazo-confgend's client")]
PJSIP = re.search(r'^cat > /etc/asterisk/pjsip\.d/01-wazo\.conf (<<EOF\n.*?^EOF$)', ENTRYPOINT, re.M | re.S).group(1)


def pjsip(**env):
    return subprocess.run(['bash', '-c', f'{CHECKS}\ncat {PJSIP}\n'], env={'PATH': '/usr/bin:/bin', **env}, capture_output=True, text=True)


class AsteriskOpensipsTest(unittest.TestCase):
    def test_the_address_of_opensips_alone_by_default(self):
        self.assertIn('\nmatch = 192.0.2.10\n', pjsip(WAZO_OPENSIPS='192.0.2.10:5095').stdout)

    def test_a_network_when_told_one(self):
        conf = pjsip(WAZO_OPENSIPS='192.0.2.10:5095', WAZO_OPENSIPS_NETWORK='10.42.1.0/24').stdout
        self.assertIn('\nmatch = 10.42.1.0/24\n', conf)
        self.assertIn('\ncontact = sip:192.0.2.10:5095\n', conf)

    def test_anything_else_is_refused(self):
        for network in ('10.42.1.0/0', '10.42.1.0/33', 'opensips', '10.42.1.0/24,10.42.2.0/24', '10.42.1.0/24\nmatch = 0.0.0.0/1'):
            with self.subTest(network):
                run = pjsip(WAZO_OPENSIPS_NETWORK=network)
                self.assertEqual(run.returncode, 1)
                self.assertIn('WAZO_OPENSIPS_NETWORK must be', run.stderr)


if __name__ == '__main__':
    unittest.main()
