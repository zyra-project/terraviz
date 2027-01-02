// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 The Zyra Project

/**
 * What the colors of a dataset mean, in words, so Orbit can say it
 * (`docs/ORBIT_EVERYWHERE_PLAN.md`, step 3).
 *
 * **These were written from the pictures, not by the chat model.** Asked
 * to read ten of them on 2027-01-02, the model Orbit runs on got four
 * wrong and sounded sure each time: for one it made up the whole scale
 * and its units. So it is never asked to read a legend here. A dataset
 * with no text says so to the model, which then sends the visitor to the
 * legend instead of guessing.
 *
 * **An entry belongs to one picture.** An uploaded legend has its SHA-256
 * in its reference, which has to match. The Science On a Sphere legends
 * were copied in under plain names, so those go by `legacy_id`: any node
 * that imported that catalog has them. Uploading a legend, or pointing to
 * one elsewhere, changes the reference, and the old text stops being used.
 *
 * To add one, look at the picture at full size and write only what it
 * shows: what is measured, the units as printed, and each color with its
 * label. The color comes first: written `0.64 to 1.3: yellow`, the model
 * gave yellow the range after it. Where a label sits on the line between
 * two blocks, give the range of each block. A person checks it against the picture.
 */

import { buildColorScaleLut, lumaToValue, parseColorScale } from '../../../../src/types/color-scale'
import type { DatasetRow } from './catalog-store'

export const LEGEND_TEXT_MAX = 700

interface LegendText {
  /** The picture's SHA-256. */
  sha256: string
  /** The `legacy_id`s whose legend it is. */
  legacy?: readonly string[]
  text: string
}

const TSUNAMI =
  'Tsunami wave amplitude. Blue to green: 0 to 0.3 meters (0 to about 1 foot). Yellow to orange: 0.3 to 1 meter (about 1 to 3 feet). Pink to red: 1 to 3 meters (about 3 to 10 feet). Deep red: above 3 meters (above 10 feet). No color: below 0.'
const PLATES = 'Lines are plate boundaries. Red: divergent. Purple: convergent. Green: transform.'
const QUAKES =
  'Earthquake depth in kilometers. Red: 0 to 25. Orange: 25 to 50. Yellow: 50 to 100. Green: 100 to 200. Blue: 200 to 400. Purple: 400 to 800.'

export const LEGEND_TEXTS: readonly LegendText[] = [
  // Hurricane Season - 2024
  {
    sha256: 'aca2d20fe1dd75d52881f5dc172e2269854887ab2d2486abc78686fafb31c8a4',
    legacy: ['INTERNAL_SOS_768'],
    text: 'Two scales. Storm tracks, by the Saffir-Simpson scale. Blue: tropical depression. Teal: tropical storm. Pale yellow: Category 1. Yellow: Category 2. Light orange: Category 3. Orange: Category 4. Red: Category 5. The ocean is sea surface temperature in degrees Celsius. Very dark blue: 0. Dark blue: 5. Blue-green: 10. Light blue-green: 15. Green: 20. Gold: 25. Red: 30.',
  },
  // Ocean Observing: Argo Buoys (by country)
  {
    sha256: 'a8c9b7a6204e1d6fed4d36aee5176999426a991987d391f43aa53c4fabda2c3a',
    legacy: ['INTERNAL_SOS_770'],
    text: 'Argo floats by the country that deployed them, with how many each has, 4,133 in all. Blue: United States (2,333). Bright crimson: Australia (310). Green: France (288). Yellow: Germany (260). Orange: Canada (197). Purple: Japan (161). Cyan: United Kingdom (133). Magenta: Italy (84). Lime: India (75). Pink: China (70). Teal: European Union (53). Lavender: Norway (38). Brown: Netherlands (35). Cream: Spain (19). Maroon, the darkest red: Korea (18). Mint: New Zealand (17). Olive: Poland (10). Peach: Bulgaria (10). Navy: Ireland (9). Deep crimson: Greece (6). Bright green: Finland (3). Mustard: Denmark (3). Gray: Colombia (1).',
  },
  // Sea Ice Age - 1984-2020 (Arctic Only)
  {
    sha256: '91cd357d2b0c7b84e66fa13429cff16fe5632bfce36d14f053bf07fa76870ed6',
    legacy: ['INTERNAL_SOS_726_ONLINE'],
    text: 'Age of Arctic sea ice in years. The youngest ice, 0 to 1 year, is dark blue-gray, and each older year is lighter, up to pale blue-gray for ice older than 4 years.',
  },
  // Human Migration - 2010 - 2015
  {
    sha256: '7ddb399c0f1e8e0c5ac5eaae6724f1d0f772c9ef614acee582957279bd1f3094',
    legacy: ['INTERNAL_SOS_690_ONLINE'],
    text: 'Net migration from 2010 to 2015, people arriving minus people leaving. Purples are countries that lost people. Darkest purple: a loss of more than 1,000,000. Purple: 500,000 to 999,999. Light purple: 100,000 to 499,999. Pale lavender: up to 99,999. Oranges are countries that gained people. Light orange: up to 100,000. Orange: 100,001 to 500,000. Dark orange: 500,001 to 1,000,000. Brown: more than 1,000,000.',
  },
  // Ocean Temperature at Depth - Seasonal
  {
    sha256: 'bcff8ec98f48d654e6e067dab033bbd96b12aeee4b48667715ed4c56c30e2624',
    legacy: ['INTERNAL_Ocean_Depth_Temps'],
    text: 'Ocean temperature in degrees Celsius. Black: -2. Cold water is dark blue, then lighter blue. Pale gray: 14. Warmer water is tan to orange. Dark red: 32.',
  },
  // Saharan Air Layer (FV3-Chem Model)
  {
    sha256: 'cfcb7954bab5924c4197ab298dee5a4f54621d6059dd3087774dca91e463c527',
    legacy: ['INTERNAL_SOS_DUST_ONLINE'],
    text: 'Fine dust in the whole column of air, in milligrams per square meter. White: 0. Pale yellow: 15. Yellow-orange: 30. Orange: 45. Dark orange-brown: 60. Dark brown: 75 and above.',
  },
  // Seal and Seabird Tracks: Pacific Ocean
  {
    sha256: 'fab0ff31d57a29cd9bcab043e4ba4b4c1c4d07eaa72dafed136f3d6c54cd09d8',
    legacy: ['INTERNAL_SOS_182_VIDEO'],
    text: 'Dotted tracks of animals. Green: sooty shearwater, a seabird. Red: northern elephant seal, migration after breeding. Magenta: northern elephant seal, migration after molting.',
  },
  // Sea Surface Salinity
  {
    sha256: '8de2fd4ae3052f5d27167ac981b473b66ee8298a945fad400d55314fc8e48f14',
    legacy: ['INTERNAL_SOS_432_VIDEO'],
    text: 'Sea surface salinity in practical salinity units, from 20 to 38. The least salty water, at 20, is dark blue. As it gets saltier it goes through blue, light blue, a narrow band of dull purple, green, yellow, orange, and red, to dark red and then pinkish gray at 38. Only the two ends are labeled.',
  },
  // Ocean Acidification: Saturation State
  {
    sha256: '51532e2e5035ef46cdec9fd6c0f8ab6e0b1dde063d864fa52818f997d43a416d',
    legacy: ['INTERNAL_SOS_173_VIDEO'],
    text: 'Aragonite saturation state. Dark red: 0. Red-brown: 1. Orange to tan: between 1 and 3. Pale blue-green: 3. Dark teal: 5.',
  },
  // Marine Debris: Garbage Patch Experiment (drifters and model)
  {
    sha256: '9be96d57899aa33c76d5babf9583f15877a5f4c5159eeca6b9b1a8cc7b917428',
    legacy: ['INTERNAL_SOS_616_VIDEO'],
    text: 'Speed in meters per second. Bright blue: 0. Light cyan: 0.25 and above.',
  },
  // Climate Model: Sea Ice Change (GFDL a1b) 1861 - 2100
  {
    sha256: '583b95aafc6e9198bbd03bfcd52c85bbfe9b4b1280b9fa9c95de5be0b02e098c',
    legacy: ['INTERNAL_SOS_207_VIDEO'],
    text: 'Sea ice concentration in percent. Dark blue: 0. Blue: 20. Sky blue: 40. Cyan: 60. Pale cyan: 80. White: 90 to 100.',
  },
  // Flu Virus Model: H1N1 - 2009
  {
    sha256: '207fdfd2e20b2815fbabac97c9238b806873834691db2dc3ebdb3eaeccabb75b',
    legacy: ['INTERNAL_SOS_307_VIDEO'],
    text: 'Estimated number of H1N1 flu cases. Pale gray: 0. Tan: 10. Orange-tan: 100. Orange-red: 1,000. Red: 10,000. After 0, each label is ten times the one before.',
  },
  // Groundwater Storage: Ice and Aquifers
  {
    sha256: '925228c96609431b680a63ddefa5bb5496e6bc4b6c36ffec765e22dcaa5e67dd',
    legacy: ['INTERNAL_SOS_125_VIDEO'],
    text: 'Terrestrial water storage in millimeters. Reds, oranges, and yellow are below zero, and blues are above. Dark red: below -260. Red to bright orange-red: -260 to -180. Orange: -180 to -100. Gold to yellow: -100 to -20. No color: -20 to 20. Palest cyan: 20 to 60. Light cyan to cyan: 60 to 140. Bright blue: 140 to 220. Dark teal-blue: above 220.',
  },
  // Lightning Detection - Jun 2011 - Aug 2012
  {
    sha256: '66af2c4a4bfab41d79d977b036608ee657a321e87dbd5f82a609f14d6aa6ae86',
    legacy: ['INTERNAL_SOS_366_VIDEO'],
    text: 'Lightning events per square kilometer in a month. White to gray: up to 0.02. Dark gray: 0.02 to 0.04. Dark blue: 0.04 to 0.08. Blue: 0.08 to 0.16. Teal: 0.16 to 0.32. Green: 0.32 to 0.64. Yellow: 0.64 to 1.3. Orange to brown: 1.3 to 2.6. Red: 2.6 to 5.1. Hot pink to dark pink: 5.1 to 10. Purple: 10 to more than 20.',
  },
  // Fossil Fuel: CO2 Release - 2011 - 2012
  {
    sha256: '3cdbc5e0f773c563a81dd34e4645c0fd9f3bf3ec0e6c2366a426c5857890c5be',
    legacy: ['INTERNAL_SOS_504_VIDEO'],
    text: 'Carbon dioxide from fossil fuels, in parts per million. Dark blue: 1 and below. Blue: 2. Lighter blue: 3. Cyan: 4. Green: 5. Yellow-green: 6. Yellow: 7. Orange: 8. Red: 9. Dark red: 10 and above.',
  },
  // Temperature Anomaly: Yearly (NOAA) - 1850 - Present
  {
    sha256: '164ea7965dbec108ab8338cbf7d479d50dc0bc6318a29c953d64c4ea9b30460b',
    legacy: ['INTERNAL_SOS_420_VIDEO'],
    text: 'How surface temperature differs from average, in degrees Celsius. Dark blue: -3, cooler than average. White: 0, average. Dark brown: 3, warmer than average. In between, cooler is blue and warmer is tan to red-brown.',
  },
  // CarbonTracker: Fixed Scale CO2 - 2000 - 2015
  {
    sha256: '1fb4743ae6defcc90746df14120fa4b4ce437d8d643582771c12824c6f5c18cc',
    legacy: ['INTERNAL_SOS_25_VIDEO'],
    text: 'Carbon dioxide in parts per million. Purple: below 365. Blue-violet: 365. Blue: 370. Cyan: 375. Green: 380. Yellow-green: 385. Yellow: 390. Orange: 395. Red: 400. Dark magenta: above 400. Purple is the low end and magenta the high end.',
  },
  // Biosphere: Marine Chlorophyll Concentration and Land Vegetation
  {
    sha256: '51e02cf22abef01939c3a0d094407b32a9540bec97b3b59509bdfbbdd0939484',
    legacy: ['INTERNAL_SOS_168_VIDEO'],
    text: 'Two scales. Ocean: chlorophyll a in milligrams per cubic meter. Purple: 0.01. Blue: 0.1. Light blue: 0.2. Cyan to green: 0.5. Green: 1. Yellow-green: 2. Yellow to orange: 5. Orange: 10. Red: 20 to 50. Land: vegetation index, running from most plants to fewest. Most: teal, then green. Middle: yellow-green and pale yellow. Fewest: orange to brown.',
  },
  // Surface Temperature
  {
    sha256: '858c4c6fd2bd2f8828c6dc3978fe57532923b99a4758da68a4bc8755669767a6',
    legacy: ['INTERNAL_SOS_491_VIDEO'],
    text: 'Daytime surface temperature. Dark blue: -60 degrees C (-76 F). Blue: -40 C (-40 F). Cyan: -20 C (-4 F). Yellow-green to yellow: 0 C (32 F). Orange: 20 C (68 F). Dark red: 50 C (122 F).',
  },
  // Hurricane Tracks: Cumulative - 1950 - 2020
  {
    sha256: 'f7c1872269303988a2246264a7d8c1bc0a2a89a9a43162e75619d4e525703e7f',
    legacy: ['INTERNAL_SOS_5'],
    text: 'Hurricane tracks by wind speed, on the Saffir-Simpson scale. Blue: tropical depression, up to 38 mph. Cyan: tropical storm, 39 to 73 mph. Palest yellow: Category 1, 74 to 95. Yellow: Category 2, 96 to 110. Light orange: Category 3, 111 to 130. Orange: Category 4, 131 to 155. Red: Category 5, 156 or more.',
  },
  // Phytoplankton Model
  {
    sha256: '89b95e6b403d32782ab3c539733dc7d24650b65d80b265fa38f3c90b92a99171',
    legacy: ['INTERNAL_SOS_630_VIDEO'],
    text: 'Four kinds of phytoplankton, each from 0 to 5 millimoles of phosphorus per square meter. Green: Prochlorococcus. Cyan: Synechococcus. Yellow: flagellates. Red: diatoms. The brighter the color, the more there is. Black is none.',
  },
  // Atmospheric Chemistry: GEOS-5 Model
  {
    sha256: '87ae1edd627d783788aa29b16dbe52a8d137a52e7033b3f458998471c176ca73',
    legacy: ['INTERNAL_SOS_369_VIDEO'],
    text: 'Tiny particles in the air. Blue: sea salt. White: sulfate. Green: black and organic carbon. Red-orange: dust.',
  },
  // Tsunami Historical Series
  {
    sha256: 'a927515322ca6b74df865a1c77b68a395e887ccd007a3d61060315bb9d970487',
    legacy: ['INTERNAL_SOS_613_VIDEO', 'INTERNAL_SOS_590_VIDEO', 'INTERNAL_SOS_599_VIDEO', 'INTERNAL_SOS_642_VIDEO', 'INTERNAL_SOS_606_VIDEO', 'INTERNAL_SOS_625_VIDEO', 'INTERNAL_SOS_605_VIDEO', 'INTERNAL_SOS_639_VIDEO'],
    text: TSUNAMI,
  },
  // Sea Surface Currents and Temperature (vegetation on land)
  {
    sha256: '7c4c25f9ca51bb458c100ca4d31f452b8dfdbce8898e2945b7042729d55404c5',
    legacy: ['INTERNAL_SOS_333_VIDEO'],
    text: 'Sea surface temperature in degrees Celsius. Blue: 0. Green: 10. Yellow-green: 20. Yellow, then orange: above 20. Red: 32.',
  },
  // Agriculture: Cropland Intensity
  {
    sha256: 'fe0a2713b92bc513e720d9deafce0cbe428de0ee58a0792dd16d21a56bed678c',
    legacy: ['INTERNAL_SOS_330_ONLINE'],
    text: 'Cropland density. Near black: least dense. Bright green: most dense.',
  },
  // Agriculture: Pastureland Intensity
  {
    sha256: '5f558d681818c973918885b0d4b99fe5bfc5496bd301219cc8053179163005af',
    legacy: ['INTERNAL_SOS_331_ONLINE'],
    text: 'Pastureland density. Near black: least dense. Orange: most dense.',
  },
  // Age of the Seafloor
  {
    sha256: 'fb2790ff63f3f1584472d6f5cb43a645916882ddbe03532ef2ac098705fe3b72',
    legacy: ['INTERNAL_SOS_119_ONLINE'],
    text: 'Age of the sea floor in millions of years. Nearly white: 0, the youngest. Light blue: 60 to 100. Lavender: 140. Purple: 200. Dark purple: 280, the oldest.',
  },
  // Light Pollution - Artificial Sky Brightness
  {
    sha256: '5905fb67751be45d72a058bd0a3a3e552c723540ed90355b842ac8ef36248196',
    legacy: ['INTERNAL_SOS_618_ONLINE'],
    text: 'Brightness of the night sky from artificial light, as a fraction of its natural brightness. Near black: below 0.01. Grays: 0.01 to 0.04. Dark to medium blue: 0.04 to 0.16. Light blue: 0.16 to 0.32. Green: 0.32 to 0.64. Olive yellow: 0.64 to 1.28. Bright yellow: 1.28 to 2.56. Orange: 2.56 to 5.12. Red: 5.12 to 10.24. Pink-purple: 10.24 to 20.5. Pale lavender: 20.5 to 41. White: above 41.',
  },
  // Agriculture: Food vs. Feed
  {
    sha256: '071eb438d0be013d8d9ece0e7100712608d74c228399d0b22611cb42290e4acf',
    legacy: ['INTERNAL_SOS_326_ONLINE'],
    text: 'What crops are mostly grown for. Green: food for people. Red: feed for livestock. Brown and orange in between: a mix.',
  },
  // Dengue Fever - 2010
  {
    sha256: '68fdeec629a679b4b87f0927b33b058350ff1989fa6d9f8bcdba46b35c234b53',
    legacy: ['INTERNAL_SOS_422_ONLINE'],
    text: 'Dengue fever, in percent. Nearly white: 0. Pale pink: 20. Salmon: 40. Orange-red: 60. Red: 80. Very dark red: 100. The legend does not say what the percent is of.',
  },
  // Human Impacts on Marine Ecosystems
  {
    sha256: 'eefb1ed81b7b9fdda86f5d4508f21c8d05b3983731a778fd026c44b5ec73e0bc',
    legacy: ['INTERNAL_SOS_143_ONLINE'],
    text: 'Human impact on the ocean. Blue: very low. Green: low. Yellow: medium. Gold: medium high. Orange: high. Dark red: very high.',
  },
  // Fisheries Species Richness
  {
    sha256: '956e9600af55b3255c6839f4a86580eac167f1ddb4fbcbd44a0b59910d77df84',
    legacy: ['INTERNAL_SOS_474_ONLINE'],
    text: 'Number of different species. Black: 0. Dark purple: 10. Purple to pink-red: between 10 and 100. Orange-red: 100. Bright yellow: 350. The steps are not even: 0 to 10 covers more than a third of the scale.',
  },
  // Ocean Observing: Buoys, Floats and Moorings
  {
    sha256: 'a75b1c844601b3ee710e4ef39381b419ef4e827344b4f430998104cdc11e1304',
    legacy: ['INTERNAL_SOS_165'],
    text: 'Buoy and float programs. Crimson: international partners. Green: IOOS partners. Yellow: Marine METAR. Orange: NDBC meteorological and ocean buoys. Purple: NERRS. Dark red: Ocean Acidification Program. Cyan: NOS CO-OPS. Lime: TAO. Teal: DART tsunami buoys. Blue: Argo floats.',
  },
  // Carbon Dioxide Concentration: GEOS-5 Model
  {
    sha256: 'fe4e2a601f0904d2afe1a9c28d79d370ddc5ff3e7dd64f259fc14506b2bdc47c',
    legacy: ['INTERNAL_SOS_499_ONLINE'],
    text: 'Two gases, each in the whole column of air. Carbon dioxide, in parts per million by volume. Near black: 375. Blue-gray: 380. Dark red-brown: 385. Light purple: 390. Dark pink: 395. Between 380 and 385 it goes through blue-green, yellow, orange, and red. Between 385 and 390 it is very dark purple. Carbon monoxide, in units of 10 to the 18th molecules per square centimeter. Black: 0. Gray: 3. Light gray: 6.',
  },
  // Climate Model
  {
    sha256: '41ec949364dd6e6d7db5b489e4055e2af8ce7d12b0966fd75dbaa4ad3869bd40',
    legacy: ['INTERNAL_SOS_SSP_GA_45', 'INTERNAL_SOS_SSP_GA_85', 'INTERNAL_SOS_SSP_GA_19'],
    text: 'Change in surface air temperature compared with the 20th century average. Dark blue: -6 C (-11 F), cooler. White: 0, no change. Dark red: 6 C (11 F), warmer. In between, cooler is teal and warmer is pink to red.',
  },
  // Climate Model
  {
    sha256: 'eb09fa33b2300bcb5b4ce9c49a9758d8ab5095f6b6dee3246fec0bec9ffc0812',
    legacy: ['INTERNAL_SOS_SSP_GP_85', 'INTERNAL_SOS_SSP_GP_45', 'INTERNAL_SOS_SSP_GP_19'],
    text: 'Change in precipitation compared with the 20th century average, in centimeters. Orange: -350, drier. White: 0, no change. Green-teal: 350, wetter.',
  },
  // Climate Model
  {
    sha256: 'd51188450962bb355c71662436697f843a6c6db47e166fa541e7258b28883ff2',
    legacy: ['INTERNAL_SOS_SSP_GS_45', 'INTERNAL_SOS_SSP_GS_85', 'INTERNAL_SOS_SSP_GS_19'],
    text: 'Change in sea surface temperature compared with the 20th century average. Dark blue: -5 C (-9 F), cooler. White: 0, no change. Dark red: 5 C (9 F), warmer.',
  },
  // Climate Model
  {
    sha256: '8021215995063d245b2cc614489f173079f940efd91e0917f19396be7c6c2a48',
    legacy: ['INTERNAL_SOS_SSP_GI_45', 'INTERNAL_SOS_SSP_GI_85', 'INTERNAL_SOS_SSP_GI_19'],
    text: 'Sea ice concentration, the percent of the sea covered by ice. Slate blue: 15 percent. Pale blue-gray: 58 percent. White: 100 percent.',
  },
  // Ocean-Atmosphere CO2 Exchange
  {
    sha256: '6fdb81994d18e0fb1f9c73628465cf7f3539b62586ea673a29ff3cd61c171151',
    legacy: ['INTERNAL_SOS_587_ONLINE'],
    text: 'Carbon dioxide moving between ocean and air, in tons per square kilometer per year. Blue: the ocean is releasing it, darkest at -400. White: 0, no exchange. Green: the ocean is absorbing it, darkest at 400.',
  },
  // Lightning Flash Rate
  {
    sha256: '679de18e354c41837777d2182e0302189d17b3fd7331312ef84638b586cc2404',
    legacy: ['INTERNAL_SOS_6_ONLINE'],
    text: 'Lightning flash rate. The legend prints no units. Darkest purple: 0.1 to 0.2. Purple: 0.2 to 0.4. Magenta: 0.4 to 0.6. Deep blue: 0.6 to 0.8. Blue: 0.8 to 1. Cyan: 1 to 2. Dark green: 2 to 4. Olive green: 4 to 6. Pale green: 6 to 8. Yellow: 8 to 10. Gold: 10 to 15. Light orange: 15 to 20. Orange: 20 to 30. Red: 30 to 40. Dull dark red: 40 to 50. Black: 50 to 70. White: above 70.',
  },
  // Wind Streamers - FIM Forecast Model
  {
    sha256: 'f055849acfb58c7b7b9d2431610b621c35174483f56a86c18f138b5031038fd0',
    legacy: ['INTERNAL_SOS_500_ONLINE'],
    text: 'Wind speed in meters per second. Blue: 0. Light blue: 10. Green: 20. Green: 30. Olive to brown: 40. Red: 50. Pink-purple: 60. Magenta: 70 to 80.',
  },
  // Forest Change (Extent, Gain, and Loss) - 2000 - 2014
  {
    sha256: '58ed57dac39aeb7ae5404a311211e2ba24ce8293d8d9057b2dae53997caa486a',
    legacy: ['INTERNAL_SOS_615_ONLINE'],
    text: 'Green: forest. Blue: forest gained. Red: forest lost. Purple: both gained and lost.',
  },
  // Sea Surface Temperature NOAA Model
  {
    sha256: 'f688b1b9dda480fb0c5a1d6c6829b3327bbe6dffafd7c65437a492b811cf4076',
    legacy: ['INTERNAL_SOS_131_ONLINE'],
    text: 'Sea surface temperature. White: below 0 C (32 F). Dark blue: 0 C (32 F). Pale teal: 10 C (50 F). Green: 20 C (68 F). Yellow to orange: between 20 and 30. Dark red: 30 C (86 F). Above that: near black.',
  },
  // COVID Total Cases - Jan - Jun 2020
  {
    sha256: '6a76acb2de3c0b9dc5fceff7a13e48b8af894ce527b25ed8e35a3badcfebf74e',
    legacy: ['ID_COVID-CASES_MOVIE'],
    text: 'Total COVID-19 cases. Yellow: near 0. Orange: between that and 600,000. Pink: 600,000. Purple: between 600,000 and 2.6 million. Dark blue: 2.6 million.',
  },
  // COVID Lockdown Restrictions - Jan-Jun 2020
  {
    sha256: 'f771ea959f2bfd926a7bd1676f8e7843ddd2da8a34c498ba5790237100c86f89',
    legacy: ['ID_RESTRICTIONS_MOVIE'],
    text: 'COVID-19 stay-at-home rules. Cream: no measures. Light orange: staying home recommended. Orange: staying home required, except for daily exercise, groceries, and essential trips. Red: staying home required with minimal exceptions.',
  },
  // Biosphere - 20 Years
  {
    sha256: '215f506d799aef538bc4ea73388a46b6f7e7bb3d9290de08aba1eeb311179b2a',
    legacy: ['ID_PIUGJTIEXC'],
    text: 'Two scales, marked only low and high. Land vegetation: low is tan, high is dark green. Ocean chlorophyll: low is purple and blue, then cyan, green, and yellow, and high is dark red.',
  },
  // Plate Tectonic Boundaries over Earthquakes of the 20th Century
  {
    sha256: '8b50c3cd467b04c56b1af09d103d1b4a4f8fa4313f3057748e98ae27cd9e9bd7',
    legacy: ['INTERNAL_SOS_boundaries_color'],
    text: `${QUAKES} ${PLATES}`,
  },
  // Plate Tectonic Boundaries over Gray Earth, Plate Tectonic Boundaries over Volcanoes
  {
    sha256: '73e0296c49d8267b2447fe5111bd6721eca255d883ea0f4a8189e5bff88d6539',
    legacy: ['INTERNAL_SOS_boundaries_gray', 'INTERNAL_SOS_boundaries_volcanoes'],
    text: PLATES,
  },
  // Ozone: Stratospheric - Real-time
  {
    sha256: '2510933b1aff64023181439f39d96697d24bcec3f7c5f1113de7f73398064c05',
    legacy: ['INTERNAL_SOS_OZONE_RT'],
    text: 'Ozone in Dobson units. Red: 100, the least ozone. Very dark purple: 220. Dark blue: 300. Teal-blue: 400. Cyan: 500, the most ozone.',
  },
  // Fires - Real-time
  {
    sha256: '6de77330882ecb7aac4f51266612b5cc17051ebaec369f8b23c5d0c2fe6fa6a5',
    legacy: ['INTERNAL_SOS_FIRE_RT'],
    text: 'Number of fires. Pale yellow: 1. Orange: 6. Dark orange-brown: 35.',
  },
  // Sea Surface Temperature - Real-time
  {
    sha256: '30243c3c69ff17c89460b4a74ca0bc785fbd42d68bab201b90fbb9f8d8cd2897',
    legacy: ['INTERNAL_SOS_SST_RT'],
    text: 'Sea surface temperature in degrees Fahrenheit. Black: 25. Blue: 41. Pale gray: 57. Light orange: 73. Dark red: 90.',
  },
  // Sea Surface Temperature Anomaly - Real-time
  {
    sha256: '9a6a5a5fba5f5114ae1f572cca8495442d23b0c10f9460f574c73018ef5d6a44',
    legacy: ['INTERNAL_SOS_SST_ANOM_RT'],
    text: 'Sea surface temperature compared with the 1981 to 2010 average. Dark blue: -5 C (-9 F), cooler. White: 0, average. Dark red: 5 C (9 F), warmer. In between, cooler is light blue and warmer is pink.',
  },
  // Snow and Ice - Real-time
  {
    sha256: '4534abea7a3e6cc4f4028d6e789eec262124a5c92407c1d2f70a010e3a9d61a9',
    legacy: ['INTERNAL_SOS_SNOW_ICE_RT'],
    text: 'White: snow. Very pale blue: ice. The two are hard to tell apart.',
  },
  // Precipitation - Real-time
  {
    sha256: 'ae8963c3d75b0c09f8b38625c120bc99070888564f06c6a3f1c9a35f603b1173',
    legacy: ['INTERNAL_SOS_PRECIP_RT'],
    text: 'Two scales of precipitation rate, in millimeters per hour. Rain. Dark greens: 0.1 to 0.5. Bright green: 0.5 to 1. Yellow-green: 1 to 2. Yellow: 2 to 3. Gold to orange: 3 to 10. Red: 10 to 20. Dark red: 20 to 50 and above. Snow and ice. Cyan: 0.1 to 0.3. Light blue: 0.3 to 1. Blue to blue-violet: 1 to 5. Dark violet to purple: 5 to 20. Magenta-purple: 20 to 50 and above.',
  },
  // Moon: Topography
  {
    sha256: 'c121d3eacc056774b1cddf96785a95a87da06e00c0fa557387b14085736246f7',
    legacy: ['INTERNAL_SOS_381_ONLINE'],
    text: 'Elevation on the Moon in meters. Pink-violet: -9,150, the lowest. Purple: -5,168. Light blue: -1,186. Green: between -1,186 and 2,796. Pale yellow: 2,796. Orange-red: 4,787. Red to pink: between 4,787 and 8,769. White to light gray: 8,769 to 10,760, the highest.',
  },
  // Tsunami: Asteroid Impact - 66 Million Years Ago
  {
    sha256: 'de808d22967cf4dc8e7cefed759cfff719fb0b529d079be7b1b995ca2481b7c5',
    legacy: ['INTERNAL_SOS_744_ONLINE'],
    text: 'Tsunami wave amplitude in meters. Dark blue: -5 and below. White: 0. Dark red: 5 and above. In between, below zero goes from bright blue to light blue, and above zero is yellow, orange, and red.',
  },
  // Ocean Surface Vorticity
  {
    sha256: '0a039da6fea6b4cbd7db555c8773a9f86b1db9e56d81780751402d7f9f8be133',
    legacy: ['INTERNAL_SOS_604_VIDEO'],
    text: 'Relative vorticity, per day. Dark brown: -0.5. Orange-tan: -0.4. Gray-tan: -0.3. Dark teal: -0.2. Medium blue: -0.1. Light blue: 0. Palest blue: about 0.05. Pale yellow: 0.1. Light green: 0.2. Green: 0.3. Dark green: 0.4. Very dark green: 0.5.',
  },
  // Earthquakes - 2001-2015
  {
    sha256: '928ac2a9356f12d43391f485e41749ba0cc384e863dfc393f55a02bcb64ac1c6',
    legacy: ['INTERNAL_SOS_643_VIDEO'],
    text: QUAKES,
  },
  // Drought Risk - Real-time
  {
    sha256: '294b71f8c59733ad33243484bed408f829502d1ce40dd0d8a7ca560f48c66ea0',
    text: 'Drought risk. Yellow: moderate. Light orange to red-orange: high. Dark red: extreme.',
  },
  // Fungi Infrastructure Map
  {
    sha256: '1c5d94792fa78a2c283a8dfd2811dae58106b6dc20b843306dbfe13be6b3fb27',
    text: 'Density of threads of arbuscular mycorrhizal fungi in soil, in meters per cubic centimeter. Dark blue-gray: below 3. Gray: 4. Olive: 5. Yellow-green: above 6.',
  },
  // Surface Ozone 2023
  {
    sha256: 'e428c4d07aa79b89395b442cbbcf9e1a2334ab5a35da7b3c76599478e8f1f5a5',
    text: 'Surface ozone in parts per billion by volume. Purple: 20 and below. Teal: 30. Light green: 40. Pale yellow: 50. Light orange: 60. Red-orange: 70. Dark red: 80 and above.',
  },
  // Global Smoke Forecast
  {
    sha256: '3d133e91983c00319e7981f5760ba98ed5d6a69e1f061057be3c2b087a9aa71e',
    text: 'Smoke in the whole column of air, in ten-thousandths of a kilogram per square meter. Pale yellow: 0, clear. Light yellow: 1. Yellow-orange: 2. Orange: 3. Dark orange-brown: 4. Dark brown: 5, heavy smoke.',
  },
  // Desert Dust — Global Transport Forecast
  {
    sha256: 'bf7a778464fe7284d32901883739a1603f6a42dc5a563048061db2c4663077b6',
    text: 'Dust in the whole column of air, in ten-thousandths of a kilogram per square meter. Palest pink: 0, clear. Light orange: 1. Dark orange: 2. Dark brown: 3, heavy dust.',
  },
  // Wildfire Smoke Forecast (Transparent) — United States (RRFS), Wildfire Smoke Overhead (2026-08-12)
  {
    sha256: 'a9c33677541bc3ce5b3640739e3b1e62b98be47f21db691a3d9bc28247c5e935',
    text: 'Smoke overhead, in milligrams per square meter. White: 0. Pale yellow: 100. Yellow-orange: 200. Orange: 300. Red-brown: 400. Dark brown: 500.',
  },
  // RRFS Smoke — Near-Surface, North America (2026-08-12)
  {
    sha256: '3df7632c03e8800abd46321a6eb03893b69634d853ad06e52093b11403d90c8f',
    text: 'Smoke at ground level, in the air people breathe, from 0 to 200 micrograms per cubic meter. White: none. Yellow-orange to orange: some. Dark brown: dense.',
  },
  // Wildfire Potential — Hourly Forecast, United States (RRFS)
  {
    sha256: 'd447464f862ac02ead0742c37d84f70579cd2063b8a3d99260c13e72eab54093',
    text: 'Hourly wildfire potential, an index. Pale yellow: 0, unfavorable to fire. Yellow-orange: 40. Red: 80. Very dark red: 120, favorable to fire growth.',
  },
  // Earth Magnetic Anomaly Grid
  {
    sha256: '0762fa4ed00372fad2d695f5c001f78f2a8207c34d2c65c9724dbd8d3ed84156',
    text: 'Magnetic anomaly in nanotesla. Very dark purple: -200 and below. Dark blue: -100. Blue: -50. Light blue: between -50 and 0. White: 0. Yellow: between 0 and 50. Orange: 50. Red-pink: 100. Purple: 200 and above.',
  },
]

const byDigest = new Map(LEGEND_TEXTS.map(l => [l.sha256, l.text]))
const byLegacyId = new Map(LEGEND_TEXTS.flatMap(l => (l.legacy ?? []).map(id => [id, l.text] as const)))

/** A plain name for a color, for the ends and steps of a scale. */
export function colorName(r: number, g: number, b: number): string {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const light = (max + min) / 510
  const spread = max - min
  if (spread < 24) return light > 0.93 ? 'white' : light > 0.7 ? 'light gray' : light > 0.35 ? 'gray' : light > 0.1 ? 'dark gray' : 'black'
  const sixth = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4
  const hue = sixth * 60
  const name =
    hue < 15 || hue >= 335 ? 'red' : hue < 45 ? 'orange' : hue < 70 ? 'yellow' : hue < 165 ? 'green' : hue < 200 ? 'cyan' : hue < 255 ? 'blue' : hue < 290 ? 'purple' : 'magenta'
  if (name === 'orange' && light < 0.38) return light < 0.2 ? 'dark brown' : 'brown'
  return light > 0.82 ? `pale ${name}` : light < 0.28 ? `dark ${name}` : name
}

/** Ranges narrower than this many codes join their neighbor, so a smooth
 *  ramp does not list the slivers between two names. */
const MIN_RUN = 6
/** More codes than this under a neighbor's name, and the list would be
 *  wrong: a scale of many thin stripes. */
const MAX_HIDDEN = 40
// A unit and not a sentence: a publisher writes it, and it goes where the
// model is told to repeat what it reads.
const UNITS = /^[\p{L}\p{N}\p{No} %°/^*.()·⋅×⁻−-]{1,24}$/u

/** The same for a dataset that carries its scale as numbers: read from
 *  the numbers, so nobody has to look at a picture. Values keep the units
 *  the publisher gave. Null when the scale is unusable. */
export function describeColorScale(raw: string | null | undefined): string | null {
  const scale = parseColorScale(raw)
  if (!scale || (scale.units && !UNITS.test(scale.units))) return null
  const lut = buildColorScaleLut(scale)
  const from = scale.dataMinLuma ?? 0
  const runs: Array<{ start: number; name: string }> = []
  let hidden = 0
  for (let code = from; code <= 256; code++) {
    const name = code > 255 ? '' : lut[code * 4 + 3] === 0 ? 'clear' : colorName(lut[code * 4], lut[code * 4 + 1], lut[code * 4 + 2])
    const last = runs.at(-1)
    if (last?.name === name) continue
    let start = code
    if (last && code - last.start < MIN_RUN && (runs.length > 1 || name)) {
      hidden += code - last.start
      runs.pop()
      // A sliver at the top joins the range below it, others the next.
      if (name) start = last.start
    }
    if (name && runs.at(-1)?.name !== name) runs.push({ start, name })
  }
  if (hidden > MAX_HIDDEN || runs.every(run => run.name === 'clear')) return null
  // Enough places to tell the colors apart whatever the scale starts at:
  // two digits turned 1000 to 1040 hPa into "1000 to 1000".
  const places = Math.min(20, Math.max(0, 2 - Math.floor(Math.log10(Math.abs(scale.vmax - scale.vmin)))))
  const value = (code: number): string =>
    code <= from ? String(scale.vmin) : code >= 255 ? String(scale.vmax) : String(Number(lumaToValue(code, scale).toFixed(places)))
  const units = scale.units && scale.units !== '1' ? `, in ${scale.units}` : ''
  const named = runs.map((run, i) => `${run.name}: ${value(run.start)} to ${value(runs[i + 1]?.start ?? 255)}`)
  const text = `What each color means${units}. ${named.join('. ')}.${runs.some(run => run.name === 'clear') ? ' Clear means nothing is drawn there.' : ''}`
  return text.length <= LEGEND_TEXT_MAX ? text : null
}

/** A legend the import or its copy into R2 put there, and not one somebody
 *  chose since: `cli/migrate-r2-assets.ts` writes the first form. */
const IMPORTED = /^r2:datasets\/[^/]+\/legend\.\w+$|^https:\/\/(?:d3sik7mbbzunjo\.cloudfront\.net|s3\.amazonaws\.com\/metadata\.sosexplorer\.gov)\//

/** What is known about a dataset's colors. `unread` is a legend nobody
 *  has put into words; `none` is a dataset without one. */
export type Legend = { kind: 'text'; text: string } | { kind: 'unread' } | { kind: 'none' }

export function legendOf(row: Pick<DatasetRow, 'legend_ref' | 'legacy_id' | 'color_scale'>): Legend {
  const ref = row.legend_ref
  const digest = ref ? /\/by-digest\/sha256\/([0-9a-f]{64})\//.exec(ref)?.[1] : undefined
  const text =
    (digest ? byDigest.get(digest) : ref && IMPORTED.test(ref) && row.legacy_id ? byLegacyId.get(row.legacy_id) : undefined) ?? describeColorScale(row.color_scale)
  return text ? { kind: 'text', text } : { kind: ref ? 'unread' : 'none' }
}
