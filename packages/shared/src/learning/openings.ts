import type { BookStatus } from '../protocol';
import { applyUciMove, canonicalPositionKey, parseFen, STARTING_FEN, type Color } from './board';

// Selected canonical lines from https://github.com/lichess-org/chess-openings (CC0).
// ECO | name | UCI moves from the standard starting position.
const ECO_LINES = `
A00|Amar Opening|g1h3
A00|Anderssen's Opening|a2a3
A00|Barnes Opening|f2f3
A00|Clemenz Opening|h2h3
A00|Grob Opening|g2g4
A00|Hungarian Opening|g2g3
A00|Kádas Opening|h2h4
A00|Lasker Simul Special|g2g3 h7h5
A00|Mieses Opening|d2d3
A00|Polish Opening|b2b4
A00|Polish Opening, with d5|b2b4 d7d5
A00|Saragossa Opening|c2c3
A00|Sodium Attack|b1a3
A00|Van Geet Opening|b1c3
A00|Van't Kruijs Opening|e2e3
A00|Ware Opening|a2a4
A01|Nimzo-Larsen Attack|b2b3
A02|Bird Opening|f2f4
A04|Zukertort Opening|g1f3
A09|Réti Opening|g1f3 d7d5 c2c4
A10|English Opening|c2c4
A15|English Opening: Anglo-Indian Defense, Scandinavian Defense, Exchange Variation|c2c4 g8f6 g1f3 d7d5 c4d5 f6d5
A21|English Opening: King's English Variation, Smyslov Defense|c2c4 e7e5 b1c3 d7d6 g1f3 c8g4
A25|English Opening: Closed, Taimanov Variation|c2c4 e7e5 b1c3 b8c6 g2g3 g7g6 a1b1 g8h6 f1g2 f8g7
A25|English Opening: King's English Variation, Taimanov Variation|c2c4 e7e5 b1c3 b8c6 g2g3 g7g6 f1g2 f8g7
A34|English Opening: Symmetrical Variation, Fianchetto Variation|c2c4 g8f6 b1c3 c7c5 g2g3
A36|English Opening: Symmetrical Variation, Two Knights, Fianchetto Variation|c2c4 c7c5 b1c3 b8c6 g2g3
A40|Australian Defense|d2d4 b8a6
A40|English Defense|d2d4 b7b6
A40|Englund Gambit|d2d4 e7e5
A40|Horwitz Defense|d2d4 e7e6
A40|Mikenas Defense|d2d4 b8c6
A40|Polish Defense|d2d4 b7b5
A40|Queen's Pawn Game|d2d4
A41|Queen's Pawn Game: Rossolimo Variation|d2d4 d7d6 g1f3 g7g6
A45|Indian Defense|d2d4 g8f6
A46|Queen's Pawn Game: Veresov Attack, Classical Defense|d2d4 g8f6 g1f3 e7e6 b1c3 d7d5 c1g5
A47|Pseudo Queen's Indian Defense|d2d4 g8f6 g1f3 b7b6
A48|London System|d2d4 g8f6 g1f3 g7g6 c1f4
A48|London System, with Bd3|d2d4 g8f6 g1f3 g7g6 c1f4 f8g7 e2e3 d7d6 f1d3
A48|London System, with Be2|d2d4 g8f6 g1f3 g7g6 c1f4 f8g7 e2e3 d7d6 f1e2
A56|Benoni Defense|d2d4 g8f6 c2c4 c7c5
A61|Benoni Defense: Fianchetto Variation|d2d4 g8f6 c2c4 e7e6 g1f3 c7c5 d4d5 e6d5 c4d5 d7d6 b1c3 g7g6 g2g3
A70|Benoni Defense: Classical Variation|d2d4 g8f6 c2c4 e7e6 g1f3 c7c5 d4d5 e6d5 c4d5 d7d6 b1c3 g7g6 e2e4
A80|Dutch Defense|d2d4 f7f5
A80|Dutch Defense: Alapin Variation|d2d4 f7f5 d1d3
A80|Dutch Defense: Manhattan Gambit, Anti-Leningrad|d2d4 f7f5 d1d3 g7g6 g2g4
A84|Dutch Defense: Classical Variation|d2d4 f7f5 c2c4 e7e6
A86|Dutch Defense: Fianchetto Variation|d2d4 f7f5 c2c4 g8f6 g2g3
A86|Dutch Defense: Leningrad Variation|d2d4 f7f5 c2c4 g8f6 g2g3 g7g6
A92|Dutch Defense: Stonewall Variation|d2d4 f7f5 c2c4 g8f6 g2g3 e7e6 f1g2 f8e7 g1f3 e8g8 e1g1 d7d5
B00|Barnes Defense|e2e4 f7f6
B00|Borg Defense|e2e4 g7g5
B00|Carr Defense|e2e4 h7h6
B00|Duras Gambit|e2e4 f7f5
B00|Goldsmith Defense|e2e4 h7h5
B00|Hippopotamus Defense|e2e4 g8h6
B00|King's Pawn Game|e2e4
B00|Lemming Defense|e2e4 b8a6
B00|Nimzowitsch Defense|e2e4 b8c6
B00|Owen Defense|e2e4 b7b6
B00|Pirc Defense|e2e4 d7d6
B00|St. George Defense|e2e4 a7a6
B00|Ware Defense|e2e4 a7a5
B01|Scandinavian Defense|e2e4 d7d5
B01|Scandinavian Defense: Blackburne Gambit|e2e4 d7d5 e4d5 c7c6 d5c6 b8c6
B01|Scandinavian Defense: Blackburne-Kloosterboer Gambit|e2e4 d7d5 e4d5 c7c6
B01|Scandinavian Defense: Classical Variation|e2e4 d7d5 e4d5 d8d5 b1c3 d5a5 d2d4 g8f6 g1f3 c8f5
B01|Scandinavian Defense: Mieses-Kotrč Variation|e2e4 d7d5 e4d5 d8d5
B01|Scandinavian Defense: Modern Variation|e2e4 d7d5 e4d5 g8f6
B01|Scandinavian Defense: Zilbermints Gambit|e2e4 d7d5 b2b4
B02|Alekhine Defense|e2e4 g8f6
B02|Alekhine Defense: Brooklyn Variation|e2e4 g8f6 e4e5 f6g8
B02|Alekhine Defense: Krejcik Variation|e2e4 g8f6 f1c4
B02|Alekhine Defense: Maróczy Variation|e2e4 g8f6 d2d3
B02|Alekhine Defense: Mokele Mbembe|e2e4 g8f6 e4e5 f6e4
B02|Alekhine Defense: Sämisch Attack|e2e4 g8f6 e4e5 f6d5 b1c3
B03|Alekhine Defense: Exchange Variation|e2e4 g8f6 e4e5 f6d5 d2d4 d7d6 c2c4 d5b6 e5d6
B06|Modern Defense|e2e4 g7g6
B07|Pirc Defense: 150 Attack, Sveshnikov-Jansa Attack|e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 c1e3 c7c6 h2h3
B07|Pirc Defense: Sveshnikov System|e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 g2g3
B08|Pirc Defense: Classical Variation|e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 g1f3
B08|Pirc Defense: Classical Variation, Quiet System|e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 g1f3 f8g7 f1e2
B09|Pirc Defense: Austrian Attack|e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 f2f4
B10|Caro-Kann Defense|e2e4 c7c6
B10|Caro-Kann Defense: Accelerated Panov Attack, Modern Variation|e2e4 c7c6 c2c4 d7d5 e4d5 c6d5 c4d5 g8f6
B12|Caro-Kann Defense: Advance Variation|e2e4 c7c6 d2d4 d7d5 e4e5
B13|Caro-Kann Defense: Exchange Variation|e2e4 c7c6 d2d4 d7d5 e4d5
B13|Caro-Kann Defense: Exchange Variation, Bulla Attack|e2e4 c7c6 d2d4 d7d5 e4d5 c6d5 g2g4
B13|Caro-Kann Defense: Exchange Variation, Rubinstein Variation|e2e4 c7c6 d2d4 d7d5 e4d5 c6d5 f1d3 b8c6 c2c3 g8f6 c1f4
B13|Caro-Kann Defense: Panov Attack|e2e4 c7c6 d2d4 d7d5 e4d5 c6d5 c2c4
B18|Caro-Kann Defense: Classical Variation|e2e4 c7c6 d2d4 d7d5 b1d2 d5e4 d2e4 c8f5
B20|Sicilian Defense|e2e4 c7c5
B21|Sicilian Defense: Smith-Morra Gambit Declined, Alapin Formation|e2e4 c7c5 d2d4 c5d4 c2c3 g8f6
B22|Sicilian Defense: Alapin Variation|e2e4 c7c5 c2c3
B23|Sicilian Defense: Closed|e2e4 c7c5 b1c3
B27|Sicilian Defense: Hyperaccelerated Dragon|e2e4 c7c5 g1f3 g7g6
B29|Sicilian Defense: Nimzowitsch Variation, Exchange Variation|e2e4 c7c5 g1f3 g8f6 e4e5 f6d5 b1c3 d5c3
B32|Sicilian Defense: Accelerated Dragon|e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6
B33|Sicilian Defense: Lasker-Pelikan Variation, Exchange Variation|e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g8f6 b1c3 e7e5 d4c6
B34|Sicilian Defense: Accelerated Dragon, Exchange Variation|e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 d4c6
B34|Sicilian Defense: Accelerated Dragon, Modern Variation|e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g7g6 b1c3
B40|Sicilian Defense: Kan Variation, Wing Attack, Fianchetto Variation|e2e4 c7c5 g1f3 e7e6 b1c3 a7a6 g2g3 b7b5 d2d4 c5d4 f3d4
B41|Sicilian Defense: Kan Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6
B41|Sicilian Defense: Kan Variation, Maróczy Bind, Hedgehog Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 c2c4 g7g6
B41|Sicilian Defense: Kan Variation, Maróczy Bind, Réti Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 c2c4
B42|Sicilian Defense: Kan Variation, Modern Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 f1d3
B42|Sicilian Defense: Kan Variation, Polugaevsky Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 f1d3 f8c5
B42|Sicilian Defense: Kan Variation, Swiss Cheese Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 f1d3 g7g6
B43|Sicilian Defense: Kan Variation, Knight Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 b1c3
B43|Sicilian Defense: Kan Variation, Wing Attack|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 a7a6 b1c3 b7b5
B44|Sicilian Defense: Taimanov Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6
B44|Sicilian Defense: Taimanov Variation, Szén Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 d4b5
B45|Sicilian Defense: Four Knights Variation, Exchange Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 b1c3 g8f6 d4c6
B47|Sicilian Defense: Taimanov Variation, Bastrikov Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 b1c3 d8c7
B48|Sicilian Defense: Taimanov Variation, Bastrikov Variation, English Attack|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 b1c3 d8c7 c1e3
B56|Sicilian Defense: Classical Variation|e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 b8c6
B60|Sicilian Defense: Richter-Rauzer Variation|e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 b8c6 c1g5
B70|Sicilian Defense: Dragon Variation|e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 g7g6
B80|Sicilian Defense: Scheveningen Variation|e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 g8f6 b1c3 d7d6
B90|Sicilian Defense: Najdorf Variation|e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6
C00|French Defense|e2e4 e7e6
C01|French Defense: Exchange Variation|e2e4 e7e6 d2d4 d7d5 e4d5
C01|French Defense: Exchange Variation, Bogoljubow Variation|e2e4 e7e6 d2d4 d7d5 e4d5 e6d5 b1c3 g8f6 c1g5 b8c6
C01|French Defense: Exchange Variation, Monte Carlo Variation|e2e4 e7e6 d2d4 d7d5 e4d5 e6d5 c2c4
C01|French Defense: Exchange Variation, Svenonius Variation|e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 e4d5 e6d5 c1g5
C02|French Defense: Advance Variation|e2e4 e7e6 d2d4 d7d5 e4e5
C03|French Defense: Tarrasch Variation|e2e4 e7e6 d2d4 d7d5 b1d2
C05|French Defense: Tarrasch Variation, Closed Variation|e2e4 e7e6 d2d4 d7d5 b1d2 g8f6
C11|French Defense: Classical Variation|e2e4 e7e6 d2d4 d7d5 b1c3 g8f6
C11|French Defense: Classical Variation, Delayed Exchange Variation|e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 e4d5
C12|French Defense: McCutcheon Variation, Exchange Variation|e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 c1g5 f8b4 e4d5
C13|French Defense: Classical Variation, Normal Variation|e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 c1g5 f8e7
C15|French Defense: Winawer Variation|e2e4 e7e6 d2d4 d7d5 b1c3 f8b4
C15|French Defense: Winawer Variation, Delayed Exchange Variation|e2e4 e7e6 d2d4 d7d5 b1c3 f8b4 e4d5
C15|French Defense: Winawer Variation, Exchange Variation, Canal Attack|e2e4 e7e6 d2d4 d7d5 b1c3 f8b4 e4d5 e6d5 f1d3 g8e7 d1h5
C25|Vienna Gambit, with Max Lange Defense|e2e4 e7e5 b1c3 b8c6 f2f4
C25|Vienna Gambit, with Max Lange Defense: Cunningham Defense|e2e4 e7e5 b1c3 b8c6 f2f4 e5f4 g1f3 f8e7
C25|Vienna Gambit, with Max Lange Defense: Knight Variation|e2e4 e7e5 b1c3 b8c6 f2f4 e5f4 g1f3
C25|Vienna Gambit, with Max Lange Defense: Pierce Gambit|e2e4 e7e5 b1c3 b8c6 f2f4 e5f4 g1f3 g7g5 d2d4
C25|Vienna Gambit, with Max Lange Defense: Quelle Gambit|e2e4 e7e5 b1c3 b8c6 f2f4 f8c5 f4e5 d7d6
C25|Vienna Gambit, with Max Lange Defense: Steinitz Gambit|e2e4 e7e5 b1c3 b8c6 f2f4 e5f4 d2d4
C25|Vienna Game|e2e4 e7e5 b1c3
C25|Vienna Game: Anderssen Defense|e2e4 e7e5 b1c3 f8c5
C25|Vienna Game: Fyfe Gambit|e2e4 e7e5 b1c3 b8c6 d2d4
C25|Vienna Game: Giraffe Attack|e2e4 e7e5 b1c3 f8c5 d1g4
C25|Vienna Game: Hamppe-Meitner Variation|e2e4 e7e5 b1c3 f8c5 c3a4
C25|Vienna Game: Max Lange Defense|e2e4 e7e5 b1c3 b8c6
C26|Vienna Game: Falkbeer Variation|e2e4 e7e5 b1c3 g8f6
C30|King's Gambit|e2e4 e7e5 f2f4
C30|King's Gambit Declined: Classical Variation|e2e4 e7e5 f2f4 f8c5
C30|King's Gambit Declined: Classical Variation, Walthoffen Attack|e2e4 e7e5 f2f4 f8c5 d1h5
C31|King's Gambit Declined: Falkbeer Countergambit|e2e4 e7e5 f2f4 d7d5
C31|King's Gambit Declined: Falkbeer Countergambit Accepted|e2e4 e7e5 f2f4 d7d5 e4d5
C31|King's Gambit Declined: Falkbeer Countergambit, Blackburne Attack|e2e4 e7e5 f2f4 d7d5 g1f3
C31|King's Gambit Declined: Falkbeer Countergambit, Hinrichsen Gambit|e2e4 e7e5 f2f4 d7d5 d2d4
C31|King's Gambit Declined: Falkbeer Countergambit, Milner-Barry Variation|e2e4 e7e5 f2f4 d7d5 b1c3
C33|King's Gambit Accepted|e2e4 e7e5 f2f4 e5f4
C33|King's Gambit Accepted: Basman Gambit|e2e4 e7e5 f2f4 e5f4 d1e2
C33|King's Gambit Accepted: Bishop's Gambit|e2e4 e7e5 f2f4 e5f4 f1c4
C33|King's Gambit Accepted: Bishop's Gambit, Classical Defense, Cozio Attack|e2e4 e7e5 f2f4 e5f4 f1c4 d8h4 e1f1 g7g5 d1f3
C39|King's Gambit Accepted: Kieseritzky Gambit, Berlin Defense|e2e4 e7e5 f2f4 e5f4 g1f3 g7g5 h2h4 g5g4 f3e5 g8f6
C39|King's Gambit Accepted: Kieseritzky Gambit, Berlin Defense, Rubinstein Variation|e2e4 e7e5 f2f4 e5f4 g1f3 g7g5 h2h4 g5g4 f3e5 g8f6 d2d4
C41|Philidor Defense|e2e4 e7e5 g1f3 d7d6
C41|Philidor Defense: Exchange Variation|e2e4 e7e5 g1f3 d7d6 d2d4 e5d4
C41|Philidor Defense: Hanham Variation|e2e4 e7e5 g1f3 d7d6 d2d4 b8d7
C41|Philidor Defense: Lopez Countergambit|e2e4 e7e5 g1f3 d7d6 f1c4 f7f5
C41|Philidor Defense: Nimzowitsch Variation|e2e4 e7e5 g1f3 d7d6 d2d4 g8f6
C41|Philidor Defense: Philidor Countergambit|e2e4 e7e5 g1f3 d7d6 d2d4 f7f5
C41|Philidor Defense: Philidor Gambit|e2e4 e7e5 g1f3 d7d6 d2d4 c8d7
C42|Petrov's Defense|e2e4 e7e5 g1f3 g8f6
C42|Petrov's Defense: Damiano Variation|e2e4 e7e5 g1f3 g8f6 f3e5 f6e4
C42|Petrov's Defense: Italian Variation|e2e4 e7e5 g1f3 g8f6 f1c4
C42|Petrov's Defense: Stafford Gambit|e2e4 e7e5 g1f3 g8f6 f3e5 b8c6
C42|Petrov's Defense: Three Knights Game|e2e4 e7e5 g1f3 g8f6 b1c3
C43|Petrov's Defense: Modern Attack|e2e4 e7e5 g1f3 g8f6 d2d4
C43|Petrov's Defense: Modern Attack, Symmetrical Variation|e2e4 e7e5 g1f3 g8f6 d2d4 d7d5
C44|Scotch Game|e2e4 e7e5 g1f3 b8c6 d2d4
C44|Scotch Game: Göring Gambit|e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 c2c3
C44|Scotch Game: Lolli Variation|e2e4 e7e5 g1f3 b8c6 d2d4 c6d4
C44|Scotch Game: Scotch Gambit, Advance Variation|e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f1c4 g8f6 e4e5
C45|Scotch Game: Classical Variation|e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f3d4 f8c5
C45|Scotch Game: Classical Variation, Intermezzo Variation|e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f3d4 f8c5 d4c6 d8f6
C47|Four Knights Game|e2e4 e7e5 g1f3 b8c6 b1c3 g8f6
C48|Four Knights Game: Spanish Variation, Classical Variation|e2e4 e7e5 g1f3 b8c6 b1c3 g8f6 f1b5 f8c5
C48|Four Knights Game: Spanish Variation, Rubinstein Variation|e2e4 e7e5 g1f3 b8c6 b1c3 g8f6 f1b5 c6d4
C48|Four Knights Game: Spanish Variation, Rubinstein Variation Accepted|e2e4 e7e5 g1f3 b8c6 b1c3 g8f6 f1b5 c6d4 f3d4
C48|Four Knights Game: Spanish Variation, Rubinstein Variation, Henneberger Variation|e2e4 e7e5 g1f3 g8f6 b1c3 b8c6 f1b5 c6d4 e1g1
C48|Four Knights Game: Spanish Variation, Rubinstein Variation, Marshall Gambit|e2e4 e7e5 g1f3 b8c6 b1c3 g8f6 f1b5 c6d4 b5a4 f8c5 f3e5 e8g8
C50|Italian Game|e2e4 e7e5 g1f3 b8c6 f1c4
C50|Italian Game: Giuoco Pianissimo|e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 d2d3
C50|Italian Game: Giuoco Piano|e2e4 e7e5 g1f3 b8c6 f1c4 f8c5
C51|Italian Game: Evans Gambit|e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 b2b4
C53|Italian Game: Classical Variation|e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3
C53|Italian Game: Classical Variation, Closed Variation|e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3 d8e7
C55|Italian Game: Two Knights Defense|e2e4 e7e5 g1f3 b8c6 f1c4 g8f6
C57|Italian Game: Two Knights Defense, Fried Liver Attack|e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5 d7d5 e4d5 f6d5 g5f7
C57|Italian Game: Two Knights Defense, Knight Attack, Normal Variation|e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5 d7d5
C60|Ruy Lopez|e2e4 e7e5 g1f3 b8c6 f1b5
C63|Ruy Lopez: Schliemann Defense|e2e4 e7e5 g1f3 b8c6 f1b5 f7f5
C63|Ruy Lopez: Schliemann Defense, Exchange Variation|e2e4 e7e5 g1f3 b8c6 f1b5 f7f5 b5c6
C64|Ruy Lopez: Classical Variation|e2e4 e7e5 g1f3 b8c6 f1b5 f8c5
C65|Ruy Lopez: Berlin Defense|e2e4 e7e5 g1f3 b8c6 f1b5 g8f6
C66|Ruy Lopez: Closed Berlin Defense, Chigorin Variation|e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 e1g1 d7d6 d2d4 f6d7
C68|Ruy Lopez: Exchange Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6
C68|Ruy Lopez: Exchange Variation, Keres Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 b1c3
C68|Ruy Lopez: Exchange Variation, Lutikov Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 b7c6
C68|Ruy Lopez: Exchange Variation, Romanovsky Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 b1c3 f7f6 d2d3
C69|Ruy Lopez: Exchange Variation, Bronstein Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 e1g1 d8d6
C69|Ruy Lopez: Exchange Variation, Gligoric Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 e1g1 f7f6
C69|Ruy Lopez: Exchange Variation, King's Bishop Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 e1g1 f8d6
C69|Ruy Lopez: Exchange Variation, Normal Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 e1g1
C70|Ruy Lopez: Morphy Defense, Alapin's Defense Deferred|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 f8b4
C70|Ruy Lopez: Morphy Defense, Classical Defense Deferred|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 f8c5
C70|Ruy Lopez: Morphy Defense, Schliemann Defense Deferred|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 f7f5
C70|Ruy Lopez: Morphy Defense, Schliemann Defense Deferred, Jaenisch Gambit Deferred|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 f7f5 e4f5
C77|Ruy Lopez: Morphy Defense, Tarrasch Variation|e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 b1c3
D00|Queen's Pawn Game: Stonewall Attack|d2d4 d7d5 e2e3 g8f6 f1d3
D02|London System|d2d4 d7d5 c1f4
D02|London System: Poisoned Pawn Variation|d2d4 g8f6 g1f3 d7d5 c1f4 c7c5 e2e3 d8b6 b1c3
D06|Queen's Gambit|d2d4 d7d5 c2c4
D07|Queen's Gambit Declined: Chigorin Defense|d2d4 d7d5 c2c4 b8c6
D07|Queen's Gambit Declined: Chigorin Defense, Exchange Variation|d2d4 d7d5 c2c4 b8c6 c4d5 d8d5
D10|Slav Defense|d2d4 d7d5 c2c4 c7c6
D10|Slav Defense: Exchange Variation|d2d4 d7d5 c2c4 c7c6 c4d5
D10|Slav Defense: Exchange Variation, Boor Attack|d2d4 d7d5 c2c4 c7c6 c4d5 c6d5 b1c3 g8f6 f2f3
D10|Slav Defense: Winawer Countergambit|d2d4 d7d5 c2c4 c7c6 b1c3 e7e5
D10|Slav Defense: Winawer Countergambit, Anti-Winawer Gambit|d2d4 d7d5 c2c4 c7c6 b1c3 e7e5 e2e4
D13|Slav Defense: Exchange Variation, Schallopp Variation|d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 e2e3 c8f5 c4d5 c6d5 b1c3
D16|Slav Defense: Alapin Variation|d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 d5c4 a2a4
D20|Queen's Gambit Accepted|d2d4 d7d5 c2c4 d5c4
D20|Queen's Gambit Accepted: Central Variation, Rubinstein Defense|d2d4 d7d5 c2c4 d5c4 e2e4 c7c5
D20|Queen's Gambit Accepted: Central Variation, Rubinstein Defense, Yefimov Gambit|d2d4 d7d5 c2c4 d5c4 e2e4 c7c5 d4d5 b7b5
D25|Queen's Gambit Accepted: Smyslov Variation|d2d4 d7d5 c2c4 d5c4 g1f3 g8f6 e2e3 g7g6
D25|Queen's Gambit Accepted: Winawer Defense|d2d4 d7d5 c2c4 d5c4 g1f3 g8f6 e2e3 c8e6
D26|Queen's Gambit Accepted: Classical Defense|d2d4 d7d5 c2c4 d5c4 g1f3 g8f6 e2e3 e7e6 f1c4 c7c5
D30|Queen's Gambit Declined|d2d4 d7d5 c2c4 e7e6
D30|Queen's Gambit Declined: Stonewall Variation|d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 e2e3 e7e6 b1d2 f6e4 f1d3 f7f5
D31|Queen's Gambit Declined: Alapin Variation|d2d4 e7e6 c2c4 b7b6 b1c3 d7d5
D31|Semi-Slav Defense: Accelerated Move Order|d2d4 d7d5 c2c4 e7e6 b1c3 c7c6
D31|Semi-Slav Defense: Anti-Noteboom, Stonewall Variation|d2d4 d7d5 c2c4 e7e6 b1c3 c7c6 e2e3 f7f5
D31|Semi-Slav Defense: Anti-Noteboom, Stonewall Variation, Portisch Gambit|d2d4 d7d5 c2c4 e7e6 b1c3 c7c6 e2e3 f7f5 g2g4
D31|Semi-Slav Defense: Marshall Gambit|d2d4 d7d5 c2c4 e7e6 b1c3 c7c6 e2e4
D35|Queen's Gambit Declined: Exchange Variation|d2d4 g8f6 c2c4 e7e6 b1c3 d7d5 c4d5
D35|Queen's Gambit Declined: Exchange Variation, Positional Variation|d2d4 g8f6 c2c4 e7e6 b1c3 d7d5 c4d5 e6d5 c1g5
D35|Queen's Gambit Declined: Exchange Variation, Sämisch Variation|d2d4 g8f6 c2c4 e7e6 g1f3 d7d5 b1c3 b8d7 c4d5 e6d5 c1f4
D36|Queen's Gambit Declined: Exchange Variation, Reshevsky Variation|d2d4 g8f6 c2c4 e7e6 b1c3 d7d5 c4d5 e6d5 c1g5 c7c6 d1c2
D41|Queen's Gambit Declined: Semi-Tarrasch Defense, Exchange Variation|d2d4 g8f6 c2c4 e7e6 g1f3 d7d5 b1c3 c7c5 c4d5 f6d5 e2e4
D43|Semi-Slav Defense|d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 e7e6
D46|Semi-Slav Defense: Chigorin Defense|d2d4 d7d5 c2c4 c7c6 b1c3 g8f6 e2e3 e7e6 g1f3 b8d7 f1d3 f8d6
D52|Queen's Gambit Declined: Cambridge Springs Defense|d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 e7e6 c1g5 b8d7 e2e3 d8a5
D60|Queen's Gambit Declined: Orthodox Defense|d2d4 g8f6 c2c4 e7e6 g1f3 d7d5 b1c3 f8e7 c1g5 e8g8 e2e3 b8d7
D80|Grünfeld Defense|d2d4 g8f6 c2c4 g7g6 b1c3 d7d5
D85|Grünfeld Defense: Exchange Variation|d2d4 g8f6 c2c4 g7g6 b1c3 d7d5 c4d5 f6d5
D90|Grünfeld Defense: Three Knights Variation|d2d4 g8f6 c2c4 g7g6 b1c3 d7d5 g1f3
E00|Catalan Opening|d2d4 g8f6 c2c4 e7e6 g2g3
E00|Catalan Opening: Hungarian Gambit|d2d4 g8f6 c2c4 e7e6 g2g3 e6e5
E01|Catalan Opening: Open Defense|d2d4 g8f6 c2c4 e7e6 g2g3 d7d5 f1g2
E01|Catalan Opening: Tarrasch Defense|d2d4 g8f6 c2c4 e7e6 g2g3 d7d5 f1g2 c7c5 g1f3 b8c6
E05|Catalan Opening: Open Defense, Classical Line|d2d4 g8f6 c2c4 e7e6 g2g3 d7d5 f1g2 d5c4 g1f3 f8e7
E06|Catalan Opening: Closed|d2d4 g8f6 c2c4 e7e6 g2g3 d7d5 f1g2 f8e7 g1f3
E12|Queen's Indian Defense|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6
E15|Queen's Indian Defense: Fianchetto Variation|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3
E15|Queen's Indian Defense: Fianchetto Variation, Nimzowitsch Variation|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3 c8a6
E15|Queen's Indian Defense: Fianchetto Variation, Nimzowitsch Variation, Nimzowitsch Attack|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3 c8a6 d1a4
E15|Queen's Indian Defense: Fianchetto Variation, Traditional Line|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3 c8b7
E17|Queen's Indian Defense: Classical Variation|d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3 c8b7 f1g2 f8e7 e1g1
E20|Nimzo-Indian Defense|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4
E24|Nimzo-Indian Defense: Sämisch Variation|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 a2a3
E30|Nimzo-Indian Defense: Leningrad Variation|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 c1g5
E32|Nimzo-Indian Defense: Classical Variation|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 d1c2
E40|Nimzo-Indian Defense: Rubinstein System, Taimanov Variation|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 b8c6
E48|Nimzo-Indian Defense: Normal Variation, Classical Defense|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 f1d3 d7d5
E51|Nimzo-Indian Defense: Normal Variation, Sämisch Deferred|d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 g1f3 d7d5 a2a3
E60|King's Indian Defense: Fianchetto Variation|d2d4 g8f6 c2c4 g7g6 g1f3 f8g7 g2g3
E60|King's Indian Defense: Fianchetto Variation, Immediate Fianchetto|d2d4 g8f6 c2c4 g7g6 g2g3
E61|King's Indian Defense|d2d4 g8f6 c2c4 g7g6 b1c3
E70|King's Indian Defense: Normal Variation|d2d4 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6
E80|King's Indian Defense: Sämisch Variation|d2d4 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6 f2f3
E92|King's Indian Defense: Exchange Variation|d2d4 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6 g1f3 e8g8 f1e2 e7e5 d4e5
`;

export interface OpeningStatus {
  eco: string | null;
  name: string | null;
  bookStatus: BookStatus;
  inBook: boolean;
  /** First observed Polyglot miss, as a one-based ply from the starting position. */
  leftBookPly: number | null;
  leftBookBy: 'you' | 'opponent' | null;
}

interface EcoEntry {
  eco: string;
  name: string;
  depth: number;
}

function buildOpeningIndex() {
  const byPrefix = new Map<string, EcoEntry>();
  const byPosition = new Map<string, EcoEntry>();
  const initial = parseFen(STARTING_FEN)!;

  for (const line of ECO_LINES.trim().split('\n')) {
    const [eco, name, prefix] = line.split('|');
    const moves = prefix.split(' ');
    let board = initial;
    for (const uci of moves) {
      const next = applyUciMove(board, uci);
      if (!next) throw new Error(`Illegal ECO line ${eco} ${name}: ${uci}`);
      board = next.board;
    }

    const entry = { eco, name, depth: moves.length };
    byPrefix.set(prefix, entry);
    const key = canonicalPositionKey(board);
    if ((byPosition.get(key)?.depth ?? 0) < entry.depth) byPosition.set(key, entry);
  }
  return { initial, byPrefix, byPosition };
}

let openingIndex: ReturnType<typeof buildOpeningIndex> | undefined;

export function detectOpeningStatus(
  historyUci: readonly string[],
  myColor: Color | null | undefined,
  polyglotBookStatus: BookStatus = 'unknown',
  prevLeftBook?: number | Pick<OpeningStatus, 'leftBookPly'> | null,
): OpeningStatus {
  let recognized: EcoEntry | undefined;
  let bookStatus = polyglotBookStatus;
  const ply = historyUci.length;
  const previous = typeof prevLeftBook === 'number' ? prevLeftBook : prevLeftBook?.leftBookPly;
  let leftBookPly = previous && Number.isInteger(previous) && previous > 0 && previous <= ply ? previous : null;

  if (ply) {
    const index = openingIndex ??= buildOpeningIndex();
    let board = index.initial;
    const prefix: string[] = [];
    for (const uci of historyUci) {
      const next = applyUciMove(board, uci);
      if (!next) {
        recognized = undefined;
        bookStatus = 'unknown';
        leftBookPly = null;
        break;
      }
      board = next.board;
      prefix.push(next.move.uci);
      const exact = index.byPrefix.get(prefix.join(' '));
      const matched = exact ?? index.byPosition.get(canonicalPositionKey(board));
      if (matched && (!recognized || matched.depth >= recognized.depth)) recognized = matched;
    }
    if (bookStatus === 'miss' && leftBookPly === null) leftBookPly = ply;
  }

  const departureColor = leftBookPly === null ? null : leftBookPly % 2 ? 'w' : 'b';
  return {
    eco: recognized?.eco ?? null,
    name: recognized?.name ?? null,
    bookStatus,
    inBook: bookStatus === 'hit',
    leftBookPly,
    leftBookBy: myColor && departureColor ? (myColor === departureColor ? 'you' : 'opponent') : null,
  };
}
