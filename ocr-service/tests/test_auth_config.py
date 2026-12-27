import unittest

from auth_config import validate_auth_config


class AuthConfigTests(unittest.TestCase):
    def test_missing_credentials_stop_startup(self):
        with self.assertRaisesRegex(RuntimeError, "authentication requires"):
            validate_auth_config(True, "", "", "production")

    def test_production_cannot_disable_auth(self):
        with self.assertRaisesRegex(RuntimeError, "OCR_ENV"):
            validate_auth_config(False, "", "", "production")

    def test_explicit_local_override(self):
        for environment in ("development", "test"):
            validate_auth_config(False, "", "", environment)

    def test_configured_auth_starts(self):
        validate_auth_config(True, "test-only", "", "production")
        validate_auth_config(True, "", "https://example.invalid/jwks", "production")

    def test_insecure_key_endpoint_stops_startup(self):
        with self.assertRaisesRegex(RuntimeError, "HTTPS"):
            validate_auth_config(True, "", "http://example.invalid/jwks", "production")
