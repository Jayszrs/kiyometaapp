import base64
import json
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
import main


class AuthBoundaryTests(unittest.TestCase):
    def test_non_object_token_data_returns_401(self):
        def encode(value):
            return base64.urlsafe_b64encode(json.dumps(value).encode()).decode().rstrip("=")
        for header, payload in (([], {}), ({}, []), (None, {})):
            token = f"{encode(header)}.{encode(payload)}.invalid"
            with self.assertRaises(main.HTTPException) as error:
                main.verify_access_token(token)
            self.assertEqual(error.exception.status_code, 401)

    def test_missing_credentials_prevent_serving(self):
        with patch.object(main, "REQUIRE_AUTH", True), \
                patch.object(main, "JWT_SECRET", ""), \
                patch.object(main, "JWKS_URL", ""):
            with self.assertRaisesRegex(RuntimeError, "authentication requires"):
                with TestClient(main.app):
                    self.fail("Service must not start without authentication configuration")

    def test_protected_endpoints_reject_anonymous_requests_before_processing(self):
        with patch.object(main, "REQUIRE_AUTH", True), \
                patch.object(main, "JWT_SECRET", "test-only"), \
                patch.object(main, "JWKS_URL", ""), \
                patch.object(main, "decode_image") as decode:
            with TestClient(main.app) as client:
                for path in ("/ocr", "/ocr/jobs", "/ocr/prepare-image"):
                    response = client.post(path, files={"file": ("test.png", b"invalid", "image/png")})
                    self.assertEqual(response.status_code, 401, path)
                for method in (client.get, client.delete):
                    self.assertEqual(method("/ocr/jobs/unknown").status_code, 401)
                self.assertEqual(client.post("/ocr/diagnostics", json={"events": []}).status_code, 401)
                decode.assert_not_called()
