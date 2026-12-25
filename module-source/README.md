# Fantasy Forge — prototype 0.2.0

Foundry VTT v14.371.

## Flow
1. Select material (iron, steel, silver, mithril).
2. The material determines the color pattern palette and its own shared exploration grid.
3. Select the item category (sword, axe, dagger, mace, bow, armor, shield, helmet).

The item selection is currently a forge session parameter; item-specific result mechanics and property grids are the next development stage. Shared cell exploration is authoritative on GM and persists in world settings, separated by material. Legacy `opened` state is retained as compatibility fallback.

Install/update by replacing module folder and hard-refreshing (Ctrl+F5).
