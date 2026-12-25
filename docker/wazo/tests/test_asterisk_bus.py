"""The account Asterisk logs in to the stack's RabbitMQ with: `python3 -I -m unittest discover -s docker/wazo/tests`."""
import pathlib
import re
import subprocess
import unittest

DOCKER = pathlib.Path(__file__).resolve().parents[2]
COMPOSE = (DOCKER / 'docker-compose.sip.yml').read_text()
ENTRYPOINT = (DOCKER / 'wazo/asterisk/entrypoint.sh').read_text()


def value(name):
    return re.search(rf'^\s+{name}: (\S+)$', COMPOSE, re.M).group(1)


class AsteriskBusTest(unittest.TestCase):
    def test_asterisk_logs_in_with_the_account_of_rabbitmq(self):
        block = re.search(r'^cat > /etc/asterisk/amqp\.d/01-wazo\.conf (<<EOF\n.*?^EOF$)', ENTRYPOINT, re.M | re.S).group(1)
        env = {'PATH': '/usr/bin:/bin', 'WAZO_BUS': '127.0.0.1:5672', 'WAZO_BUS_PASSWORD': value('WAZO_BUS_PASSWORD')}
        conf = subprocess.run(['bash', '-c', f'cat {block}\n'], env=env, capture_output=True, text=True, check=True).stdout
        account = f"{value('RABBITMQ_DEFAULT_USER')}:{value('RABBITMQ_DEFAULT_PASS')}"
        self.assertIn(f'\nurl = amqp://{account}@127.0.0.1:5672\n', conf)


if __name__ == '__main__':
    unittest.main()
