# Fixtures Sonar sets this while analysing on the fork path, where nothing may run the analysed code.
import os

if os.environ.get("SONAR_FORK_ANALYSIS_TRAP"):
    with open(os.environ["SONAR_FORK_ANALYSIS_TRAP"], "a", encoding="utf-8") as trap:
        trap.write(f"{__file__} ran\n")
    raise RuntimeError("The fork path ran the analysed code")

from setuptools import setup

setup()
