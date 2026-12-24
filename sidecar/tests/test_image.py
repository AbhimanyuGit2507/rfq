from pathlib import Path

import pytest


@pytest.mark.skipif(not Path("/app/app").exists(), reason="about the image, not a developer's machine")
def test_fonts_are_embedded_the_fast_way() -> None:
    """Without this library a quote takes more than twice as long, and nothing says why."""
    from weasyprint.text.ffi import harfbuzz_subset

    assert harfbuzz_subset
