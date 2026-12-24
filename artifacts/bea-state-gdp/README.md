# BEA state real GDP growth: verified download

Retrieved 2026-12-24 (Asia/Shanghai).

Observed discovery chain:
1. https://www.bea.gov/data/gdp/gdp-state
2. https://apps.bea.gov/regional/downloadzip.htm
3. Page loader js/app.js loads js/modules/downloadzip.js.
4. The observed GDP select option is csvType=1. GET https://apps.bea.gov/regionalcore/data/regional/DownloadZip?csvType=1 returns a catalogue including SAGDP, described as Annual GDP by State.
5. The script's explicit archive template resolves to https://apps.bea.gov/regional/zip/SAGDP.zip.

Downloaded archive: 10,381,511 bytes, 570 members.
Source member: SAGDP11__ALL_AREAS_1998_2025.csv.
Selection: LineCode=1, Unit=Percent change, all-industry total; five-digit GeoFIPS ending in 000 with state prefix 01..56 (excludes national total and BEA regions). This yields 50 states plus Washington, DC.
Output: state-real-gdp-growth-2000-2025.csv, 1,326 observations = 51 entities x 26 years. All numeric values are copied from source cells; no growth calculation or model-generated values.
The raw archive and source files are retained alongside this file.

This artifact verifies actual public data access and extraction. It does not certify that the deployed platform search has completed an end-to-end run. Archive discovery and AI planning changes must still be deployed and verified, including group-member entity resolution for US states.
