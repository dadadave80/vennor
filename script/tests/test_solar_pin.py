import unittest

from script.rehearse_deployment import solar_path


class SolarPinTest(unittest.TestCase):
    def test_solar_on_path_is_the_pinned_release(self):
        # foundry.toml compiles with `solar` from PATH; any other build changes the CREATE2 hook
        # address, so the SDK parity vectors and fixture gas no longer match.
        solar_path()
