"""Check Docker Hub authentication without running any release steps."""

import re
import unittest
from pathlib import Path

import yaml

WORKFLOWS = Path(__file__).resolve().parents[1] / "workflows"


class DockerPublishing(unittest.TestCase):
    def test_oidc_only(self):
        for filename, environment, count in [
            ("release.yaml", "production", 6),
            ("dev-release.yaml", "dev", 6),
            ("qa-image.yaml", "dev", 1),
        ]:
            source = (WORKFLOWS / filename).read_text()
            self.assertNotIn("DOCKERHUB_ACCESS_TOKEN", source)
            publishers = 0
            for job_id, job in yaml.safe_load(source)["jobs"].items():
                steps = job.get("steps", [])
                logins = [s for s in steps if s.get("uses", "").startswith("docker/login-action@")]
                pushes = [s for s in steps if re.search(
                    r"docker (push|buildx imagetools create)", s.get("run", "")
                ) or s.get("with", {}).get("push") is True]
                if not logins and not pushes:
                    continue
                publishers += 1
                with self.subTest(workflow=filename, job=job_id):
                    self.assertEqual(job["environment"], environment)
                    self.assertEqual(job["permissions"]["id-token"], "write")
                    self.assertEqual(len(logins), 1)
                    login = logins[0]
                    self.assertNotIn("if", login)
                    self.assertNotIn("continue-on-error", login)
                    self.assertEqual(login["with"], {"username": "mycadet"})
                    self.assertEqual(login["env"]["DOCKERHUB_OIDC_CONNECTIONID"],
                                     "${{ vars.DOCKERHUB_OIDC_CONNECTIONID }}")
                    for push in pushes:
                        self.assertLess(steps.index(login), steps.index(push))
                    for step in steps:
                        if "uses" in step:
                            self.assertRegex(step["uses"], r"@[a-f0-9]{40}$")
            self.assertEqual(publishers, count, filename)


if __name__ == "__main__":
    unittest.main()
