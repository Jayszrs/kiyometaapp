"""Fail-closed startup policy, separate from token verification."""


def validate_auth_config(require_auth, jwt_secret, jwks_url, environment):
    if not require_auth:
        if environment not in {"development", "test"}:
            raise RuntimeError(
                "OCR_REQUIRE_AUTH=0 requires OCR_ENV=development or test."
            )
        return
    if not (jwt_secret or jwks_url):
        raise RuntimeError(
            "OCR authentication requires SUPABASE_JWT_SECRET or SUPABASE_JWKS_URL."
        )
    if jwks_url and not jwks_url.startswith("https://"):
        raise RuntimeError("SUPABASE_JWKS_URL must use HTTPS.")
