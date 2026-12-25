//! Defines the Row type which makes up lines in the grid.

use std::cmp::{max, min};
use std::ops::{Index, IndexMut, Range, RangeFrom, RangeFull, RangeTo, RangeToInclusive};
use std::slice;

#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};

use crate::grid::GridCell;
use crate::index::Column;
use crate::term::cell::{Flags, ResetDiscriminant};
use crate::wmux_alloc::{self, HIDDEN, ROW};

/// A row in the grid.
#[derive(Default, Clone, Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
// wmux: `hidden` is skipped, and serde's derive would otherwise ask `T: Default`
// for it; Row deserializes for any `T` it did before.
#[cfg_attr(feature = "serde", serde(bound(deserialize = "T: Deserialize<'de>")))]
pub struct Row<T> {
    inner: Vec<T>,

    /// Maximum number of occupied entries.
    ///
    /// This is the upper bound on the number of elements in the row, which have been modified
    /// since the last reset. All cells after this point are guaranteed to be equal.
    pub(crate) occ: usize,

    /// wmux: the cells of an alternate-screen row past a narrower width, kept
    /// as xterm.js keeps them (its line keeps its length) and shown again by a
    /// later widen. Only a resize without reflow keeps them (`hide_past`); a
    /// reset row is a new line, at the current width. Not serialized: a
    /// serialized grid keeps upstream's format (the ref tests' grids), and a
    /// deserialized row has none, as a row read back at its width would.
    /// Boxed as an array of one so the box is allocated fallibly
    /// (`wmux_alloc::boxed`) and the field stays one pointer wide.
    #[cfg_attr(feature = "serde", serde(default, skip))]
    hidden: Option<Box<[Vec<T>; 1]>>,

    /// wmux: one past the column where the empty cells a widen gave this
    /// soft-wrapped row, or an erase left at its edge, begin (0: none).
    /// xterm leaves the cursor's paragraph unreflowed, so a widen's cells stay
    /// empty there, and an erase leaves empty cells, unlike the blanks a
    /// program printed up to the wrap. Gone once the row is reset or its
    /// cells move.
    #[cfg_attr(feature = "serde", serde(default, skip))]
    empty_mark: usize,
}

impl<T: PartialEq> PartialEq for Row<T> {
    fn eq(&self, other: &Self) -> bool {
        self.inner == other.inner
    }
}

impl<T: Default> Row<T> {
    /// Create a new terminal row.
    ///
    /// Ideally the `template` should be `Copy` in all performance sensitive scenarios.
    ///
    /// wmux: reserved fallibly (`wmux_alloc`), then filled without the
    /// unsafe writes upstream used.
    pub fn new(columns: usize) -> Row<T> {
        debug_assert!(columns >= 1);

        let mut inner: Vec<T> = wmux_alloc::with_capacity(columns, ROW);
        inner.resize_with(columns, T::default);

        Row { inner, occ: 0, hidden: None, empty_mark: 0 }
    }

    /// Increase the number of columns in the row.
    #[inline]
    pub fn grow(&mut self, columns: usize) {
        if self.inner.len() >= columns {
            return;
        }
        let additional = columns - self.inner.len();
        wmux_alloc::reserve(&mut self.inner, additional, ROW);

        // wmux: kept cells come back first, up to the new width; xterm drops
        // the rest (its line takes the new width).
        if let Some(hidden) = self.hidden.take() {
            let [mut hidden] = *hidden;
            hidden.truncate(columns - self.inner.len());
            self.inner.append(&mut hidden);
            // An erase's empty run in the kept cells stays unwritten.
            let written = match self.empty_mark {
                0 => self.inner.len(),
                mark => min(mark - 1, self.inner.len()),
            };
            self.occ = max(self.occ, written);
        }

        self.inner.resize_with(columns, T::default);
    }

    /// wmux: narrow to `columns` without reflow, keeping the cells past it in
    /// front of any already kept (see `hidden`).
    pub(crate) fn hide_past(&mut self, columns: usize) {
        if self.inner.len() <= columns {
            return;
        }

        // The empty run's start, which `occ` alone no longer gives once it
        // is clamped to the visible cells: a widen restores the run from it.
        if self.empty_mark != 0 {
            self.empty_mark = max(self.empty_mark - 1, self.occ) + 1;
        }
        let mut cut = wmux_alloc::split_off(&mut self.inner, columns, ROW);
        self.occ = min(self.occ, columns);
        match self.hidden.as_mut() {
            // The box already there takes the cells: no allocation for it.
            Some(hidden) => {
                wmux_alloc::append(&mut cut, &mut hidden[0], ROW);
                hidden[0] = cut;
            },
            None => self.hidden = Some(wmux_alloc::boxed(cut, HIDDEN)),
        }
    }

    /// Reduce the number of columns in the row.
    ///
    /// This will return all non-empty cells that were removed.
    pub fn shrink(&mut self, columns: usize) -> Option<Vec<T>>
    where
        T: GridCell,
    {
        if self.inner.len() <= columns {
            return None;
        }

        // wmux: the cells an erase left at the edge of a paragraph's last row
        // carry no content in xterm, whatever their background, so they are
        // cut, not wrapped. A row that wraps on counts its whole width there
        // (`getWrappedLineTrimmedLength`).
        let wraps = self.inner.last().is_some_and(|cell| cell.flags().contains(Flags::WRAPLINE));
        let written = if wraps { self.inner.len() } else { self.empty_from().unwrap_or(self.inner.len()) };

        // Split off cells for a new row.
        let mut new_row = wmux_alloc::split_off(&mut self.inner, columns, ROW);
        let written = written.saturating_sub(columns).min(new_row.len());
        let index = new_row[..written].iter().rposition(|c| !c.is_empty()).map_or(0, |i| i + 1);
        new_row.truncate(index);

        self.occ = min(self.occ, columns);
        if self.empty_mark > columns {
            self.empty_mark = 0;
        }

        if new_row.is_empty() { None } else { Some(new_row) }
    }

    /// Reset all cells in the row to the `template` cell.
    #[inline]
    pub fn reset<D>(&mut self, template: &T)
    where
        T: ResetDiscriminant<D> + GridCell,
        D: PartialEq,
    {
        debug_assert!(!self.inner.is_empty());

        // Mark all cells as dirty if template cell changed.
        let len = self.inner.len();
        // wmux: a row with empty cells marked has its wrap flag past `occ`.
        if self.empty_mark != 0 {
            self.occ = len;
        }
        if self.inner[len - 1].discriminant() != template.discriminant() {
            self.occ = len;
        }

        // Reset every dirty cell in the row.
        for item in &mut self.inner[0..self.occ] {
            item.reset(template);
        }

        self.occ = 0;

        // wmux: a reset row is a new line, at the current width.
        self.hidden = None;
        self.empty_mark = 0;
    }

    /// wmux: reset over the row's whole physical width, kept cells included,
    /// as xterm fills a whole erased line (ED); they stay kept.
    pub(crate) fn reset_keep_width<D>(&mut self, template: &T)
    where
        T: ResetDiscriminant<D> + GridCell,
        D: PartialEq,
    {
        let hidden = self.hidden.take();
        self.reset(template);
        if let Some(mut hidden) = hidden {
            for item in hidden[0].iter_mut() {
                item.reset(template);
            }
            self.hidden = Some(hidden);
        }
    }
}

#[allow(clippy::len_without_is_empty)]
impl<T> Row<T> {
    #[inline]
    pub fn from_vec(vec: Vec<T>, occ: usize) -> Row<T> {
        Row { inner: vec, occ, hidden: None, empty_mark: 0 }
    }

    /// wmux: where the empty cells a widen gave this soft-wrapped row, or an
    /// erase left at its edge, begin, past anything written since: every
    /// write through the row moves `occ` past the cells it reaches, so a
    /// blank printed there later is content.
    pub fn empty_from(&self) -> Option<usize> {
        let mark = self.empty_mark.checked_sub(1)?;
        let from = mark.max(self.occ);
        (from < self.inner.len()).then_some(from)
    }

    /// wmux: drop the mark when the row's cells move. An erase's empty run can
    /// hold its background past `occ`, so `occ` covers the row again.
    fn forget_mark(&mut self) {
        if self.empty_mark != 0 {
            self.occ = self.inner.len();
            self.empty_mark = 0;
        }
    }

    /// wmux: mark the cells from `column` on as the empty ones a widen added.
    pub(crate) fn set_empty_from(&mut self, column: usize) {
        if self.empty_mark == 0 || column < self.empty_mark - 1 {
            self.empty_mark = column + 1;
        }
    }

    /// wmux: an erase left the cells from `column` to the edge empty (blanks
    /// in the default foreground, in the erase background). They count as
    /// unwritten, so the serializer replays them as erased, not printed;
    /// `reset` still resets the whole row, as for any mark.
    pub(crate) fn mark_erased_from(&mut self, column: usize) {
        self.empty_mark = column + 1;
        self.occ = min(self.occ, column);
    }

    /// wmux: the blanks from `column` to the edge, as an erase in their own
    /// background would leave them.
    pub(crate) fn blank_from(&mut self, column: usize)
    where
        T: GridCell + Default,
    {
        for cell in &mut self.inner[column..] {
            let blank = std::mem::take(cell);
            cell.reset(&blank);
        }
        self.mark_erased_from(column);
    }

    /// wmux: a default cell at `column`, not counted as written: the cell
    /// xterm's narrowing nulls after a reflowed line's content, inside the
    /// row's empty run.
    pub(crate) fn null_at(&mut self, column: usize)
    where
        T: Default,
    {
        if let Some(cell) = self.inner.get_mut(column) {
            *cell = T::default();
        }
    }

    /// wmux: take the wrap flag off the last cell without counting it as a
    /// write (`occ`), so a resize keeps an earlier widen's empty cells.
    pub(crate) fn take_wrap(&mut self) -> bool
    where
        T: GridCell,
    {
        let Some(cell) = self.inner.last_mut() else { return false };
        let wrapped = cell.flags().contains(Flags::WRAPLINE);
        cell.flags_mut().remove(Flags::WRAPLINE);
        wrapped
    }

    /// wmux: set the wrap flag on the last cell. On a row with empty cells
    /// marked it does not count as a write: `reset` then resets the whole
    /// row, that flag included.
    pub(crate) fn put_wrap(&mut self)
    where
        T: GridCell,
    {
        if self.empty_mark == 0 {
            self.occ = self.inner.len();
        }
        if let Some(cell) = self.inner.last_mut() {
            cell.flags_mut().insert(Flags::WRAPLINE);
        }
    }

    /// wmux: how many cells are kept past the visible width.
    #[inline]
    pub fn hidden_len(&self) -> usize {
        self.hidden.as_ref().map_or(0, |hidden| hidden[0].len())
    }

    /// wmux: the cells kept past the visible width, which xterm's line still
    /// holds and its text read still returns.
    #[inline]
    pub fn hidden_cells(&self) -> &[T] {
        self.hidden.as_ref().map_or(&[], |hidden| &hidden[0][..])
    }

    /// wmux: run `f` over the row's physical cells, the visible ones then the
    /// kept ones, as xterm's line operations (ICH, DCH, ECH, insert mode) do.
    pub(crate) fn with_physical<R>(&mut self, f: impl FnOnce(&mut [T]) -> R) -> R {
        let visible = self.inner.len();
        self.occ = visible;
        self.empty_mark = 0;
        match self.hidden.as_mut() {
            None => f(&mut self.inner),
            Some(hidden) => {
                let hidden = &mut hidden[0];
                // Both vectors keep their buffers: no allocation per edit
                // after the first.
                wmux_alloc::append(&mut self.inner, hidden, ROW);
                wmux_alloc::reserve(hidden, self.inner.len() - visible, ROW);
                let result = f(&mut self.inner);
                hidden.extend(self.inner.drain(visible..));
                result
            },
        }
    }

    /// wmux: forget the kept cells (the row's screen is no longer shown).
    pub(crate) fn drop_hidden(&mut self) {
        self.hidden = None;
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.inner.len()
    }

    #[inline]
    pub fn last(&self) -> Option<&T> {
        self.inner.last()
    }

    #[inline]
    pub fn last_mut(&mut self) -> Option<&mut T> {
        self.occ = self.inner.len();
        self.inner.last_mut()
    }

    #[inline]
    pub fn append(&mut self, vec: &mut Vec<T>)
    where
        T: GridCell,
    {
        wmux_alloc::reserve(&mut self.inner, vec.len(), ROW);
        self.forget_mark();
        self.occ += vec.len();
        self.inner.append(vec);
    }

    #[inline]
    pub fn append_front(&mut self, mut vec: Vec<T>) {
        wmux_alloc::reserve(&mut vec, self.inner.len(), ROW);
        // wmux: the row's cells move right by the cells put in front, and its
        // empty run with them: a reflow carries a paragraph's cells into its
        // last row this way, and that row's erase must still be seen there
        // (`Row::shrink`). `reset` covers the run past `occ` while marked.
        if self.empty_mark != 0 {
            self.empty_mark += vec.len();
        }
        self.occ += vec.len();

        vec.append(&mut self.inner);
        self.inner = vec;
    }

    /// Check if all cells in the row are empty.
    #[inline]
    pub fn is_clear(&self) -> bool
    where
        T: GridCell,
    {
        self.inner.iter().all(GridCell::is_empty)
    }

    #[inline]
    pub fn front_split_off(&mut self, at: usize) -> Vec<T> {
        self.forget_mark();
        self.occ = self.occ.saturating_sub(at);

        let mut split = wmux_alloc::split_off(&mut self.inner, at, ROW);
        std::mem::swap(&mut split, &mut self.inner);
        split
    }
}

impl<'a, T> IntoIterator for &'a Row<T> {
    type IntoIter = slice::Iter<'a, T>;
    type Item = &'a T;

    #[inline]
    fn into_iter(self) -> slice::Iter<'a, T> {
        self.inner.iter()
    }
}

impl<'a, T> IntoIterator for &'a mut Row<T> {
    type IntoIter = slice::IterMut<'a, T>;
    type Item = &'a mut T;

    #[inline]
    fn into_iter(self) -> slice::IterMut<'a, T> {
        self.occ = self.len();
        self.inner.iter_mut()
    }
}

impl<T> Index<Column> for Row<T> {
    type Output = T;

    #[inline]
    fn index(&self, index: Column) -> &T {
        &self.inner[index.0]
    }
}

impl<T> IndexMut<Column> for Row<T> {
    #[inline]
    fn index_mut(&mut self, index: Column) -> &mut T {
        self.occ = max(self.occ, *index + 1);
        &mut self.inner[index.0]
    }
}

impl<T> Index<Range<Column>> for Row<T> {
    type Output = [T];

    #[inline]
    fn index(&self, index: Range<Column>) -> &[T] {
        &self.inner[(index.start.0)..(index.end.0)]
    }
}

impl<T> IndexMut<Range<Column>> for Row<T> {
    #[inline]
    fn index_mut(&mut self, index: Range<Column>) -> &mut [T] {
        self.occ = max(self.occ, *index.end);
        &mut self.inner[(index.start.0)..(index.end.0)]
    }
}

impl<T> Index<RangeTo<Column>> for Row<T> {
    type Output = [T];

    #[inline]
    fn index(&self, index: RangeTo<Column>) -> &[T] {
        &self.inner[..(index.end.0)]
    }
}

impl<T> IndexMut<RangeTo<Column>> for Row<T> {
    #[inline]
    fn index_mut(&mut self, index: RangeTo<Column>) -> &mut [T] {
        self.occ = max(self.occ, *index.end);
        &mut self.inner[..(index.end.0)]
    }
}

impl<T> Index<RangeFrom<Column>> for Row<T> {
    type Output = [T];

    #[inline]
    fn index(&self, index: RangeFrom<Column>) -> &[T] {
        &self.inner[(index.start.0)..]
    }
}

impl<T> IndexMut<RangeFrom<Column>> for Row<T> {
    #[inline]
    fn index_mut(&mut self, index: RangeFrom<Column>) -> &mut [T] {
        self.occ = self.len();
        &mut self.inner[(index.start.0)..]
    }
}

impl<T> Index<RangeFull> for Row<T> {
    type Output = [T];

    #[inline]
    fn index(&self, _: RangeFull) -> &[T] {
        &self.inner[..]
    }
}

impl<T> IndexMut<RangeFull> for Row<T> {
    #[inline]
    fn index_mut(&mut self, _: RangeFull) -> &mut [T] {
        self.occ = self.len();
        &mut self.inner[..]
    }
}

impl<T> Index<RangeToInclusive<Column>> for Row<T> {
    type Output = [T];

    #[inline]
    fn index(&self, index: RangeToInclusive<Column>) -> &[T] {
        &self.inner[..=(index.end.0)]
    }
}

impl<T> IndexMut<RangeToInclusive<Column>> for Row<T> {
    #[inline]
    fn index_mut(&mut self, index: RangeToInclusive<Column>) -> &mut [T] {
        self.occ = max(self.occ, *index.end + 1);
        &mut self.inner[..=(index.end.0)]
    }
}
