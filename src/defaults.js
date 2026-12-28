'use strict';

const DEFAULT_TITLE = 'Bingo partagé';

const MIN_GRID_SIZE = 3;
const MAX_GRID_SIZE = 7;
const DEFAULT_GRID_SIZE = 5;
const GRID_SIZES = Object.freeze(
  Array.from({ length: MAX_GRID_SIZE - MIN_GRID_SIZE + 1 }, (_, index) => MIN_GRID_SIZE + index),
);

const DEFAULT_CELL_LABELS = Object.freeze([
  'Faire connaissance',
  'Partager une anecdote',
  'Rire ensemble',
  'Donner un compliment',
  'Découvrir quelque chose',
  'Prendre une pause',
  'Aider quelqu’un',
  'Poser une question',
  'Être surpris',
  'Boire un café',
  'Parler de ses passions',
  'Rencontrer un nouveau visage',
  'Improviser',
  'Partager une bonne nouvelle',
  'Prendre une photo',
  'Écouter attentivement',
  'Trouver un point commun',
  'Prendre des nouvelles',
  'Encourager quelqu’un',
  'Vivre un imprévu',
  'Apprendre quelque chose',
  'Sourire',
  'Participer à une discussion',
  'Créer un souvenir',
  'Terminer la grille',
]);

module.exports = {
  DEFAULT_TITLE,
  DEFAULT_CELL_LABELS,
  MIN_GRID_SIZE,
  MAX_GRID_SIZE,
  DEFAULT_GRID_SIZE,
  GRID_SIZES,
};
