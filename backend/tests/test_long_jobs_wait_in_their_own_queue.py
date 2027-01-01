"""A nightly recalculation must not hold up a password-reset mail: long jobs have a queue, and a worker, of their own."""
import pathlib
import re

import pytest
import yaml

from apps.scheduler import jobs, registry
from config.celery import app

ROOT = pathlib.Path(__file__).resolve().parents[2]
COMPOSE = yaml.safe_load((ROOT / "docker-compose.yml").read_text())


def _queue(name):
    return app.amqp.router.route({}, name)["queue"].name


@pytest.mark.parametrize("name", ["ledger.recalculate_tenant", "audit.prune_logs_for_tenant", "soul_assist.run_eval",
                                  "soul_accounts.build_data_export"])
def test_long_work_goes_to_the_batch_queue(name):
    assert _queue(name) == registry.BATCH_QUEUE


@pytest.mark.parametrize("name", ["authentication.send_reset_code_mail", "soul_push.sweep",
                                  "workflow.process_timeouts_for_tenant", "reincarnation.announce_grab_for_tenant"])
def test_mail_and_frequent_sweeps_stay_on_the_default_queue(name):
    assert _queue(name) == registry.DEFAULT_QUEUE


@pytest.mark.parametrize("name", ["soul_push.send", "events.deliver_webhook", "chat.sync_rooms"])
def test_calls_to_outside_servers_do_not_wait_with_the_mail(name):
    assert _queue(name) == registry.OUTBOUND_QUEUE


def test_the_routed_names_are_real_tasks_or_jobs():
    app.loader.import_default_modules()
    assert set(app.tasks) | set(jobs.HANDLERS) >= registry.BATCH_TASKS | registry.OUTBOUND_TASKS | registry.PROMPT_TASKS


def test_every_queue_has_a_worker_in_compose_and_every_worker_has_the_media():
    media = COMPOSE["x-django-env"]["MEDIA_ROOT"]
    workers = {n: s for n, s in COMPOSE["services"].items() if " worker " in str(s.get("command"))}
    read = {re.search(r"-Q (\S+)", s["command"]).group(1) for s in workers.values()}
    assert read == {q.name for q in app.conf.task_queues}
    backend = next(v for v in COMPOSE["services"]["backend"]["volumes"] if v.endswith(":" + media))
    for name, service in workers.items():
        assert backend in service.get("volumes", []), f"{name} writes media the backend cannot see"
