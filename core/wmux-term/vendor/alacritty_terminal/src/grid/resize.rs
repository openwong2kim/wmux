//! Grid resize and reflow.

use std::cmp::{Ordering, max, min};
use std::mem;

use crate::index::{Boundary, Column, Line, Point};
use crate::term::cell::{Flags, ResetDiscriminant};

use crate::grid::row::Row;
use crate::grid::{Dimensions, Grid, GridCell, InputRow};
use crate::wmux_alloc::{self, REFLOW, ROW};

impl<T: GridCell + Default + PartialEq> Grid<T> {
    // wmux: xterm's default reflowCursorLine=false leaves the entire cursor
    // paragraph in place. Storage indices run from the bottom towards history.
    // Under ConPTY's rules no paragraph stays: an empty range.
    fn cursor_paragraph(&self) -> std::ops::RangeInclusive<usize> {
        if self.conpty_rows {
            #[allow(clippy::reversed_empty_ranges)]
            return 1..=0;
        }
        let mut first = self.cursor.point.line;
        let mut last = first;
        while first > self.topmost_line()
            && self[Line(first.0 - 1)][self.last_column()].flags().contains(Flags::WRAPLINE)
        {
            first -= 1;
        }
        while last < self.bottommost_line()
            && self[last][self.last_column()].flags().contains(Flags::WRAPLINE)
        {
            last += 1;
        }
        (self.lines as i32 - last.0 - 1) as usize
            ..=(self.lines as i32 - first.0 - 1) as usize
    }

    /// `next_starts_wide`: the row below, which a soft-wrapped row continues
    /// into, starts with a fullwidth glyph.
    fn resize_cursor_row(row: &mut Row<T>, columns: usize, next_starts_wide: bool) {
        let wrapped = row.take_wrap();
        let old = row.len();
        if row.len() > columns {
            row.shrink(columns);
            // wmux: xterm's trim resets a fullwidth glyph cut at the new edge
            // to an empty cell (`BufferLine.resize`); its trailing half is gone.
            // Before a row that starts with a fullwidth glyph, xterm reads that
            // empty last cell as the glyph's wrap gap (its reflow and its
            // serializer both do), which is what a leading spacer is here.
            if columns > 0 && row[Column(columns - 1)].flags().contains(Flags::WIDE_CHAR) {
                let mut cell = T::default();
                if wrapped && next_starts_wide {
                    cell.flags_mut().insert(Flags::LEADING_WIDE_CHAR_SPACER);
                }
                row[Column(columns - 1)] = cell;
            }
        } else { row.grow(columns); }
        // wmux: a soft-wrapped row grown here has empty cells xterm never
        // wrote (its paragraph is not reflowed); the serializer keeps them so.
        if wrapped && old < columns {
            row.set_empty_from(old);
        }
        if wrapped { row.put_wrap(); }
    }

    /// Resize the grid's width and/or height.
    pub fn resize<D>(&mut self, reflow: bool, lines: usize, columns: usize)
    where
        T: ResetDiscriminant<D>,
        D: PartialEq,
    {
        // Use empty template cell for resetting cells due to resize.
        let template = mem::take(&mut self.cursor.template);
        // wmux: set again below only by a narrowing that reflows.
        self.narrowing_added = 0;
        self.narrowing_clipped = false;

        let pending_wrap = self.cursor.input_needs_wrap;
        let input = self.input_row.filter(|input| self.is_untouched(input, pending_wrap));

        match self.lines.cmp(&lines) {
            Ordering::Less => self.grow_lines(lines),
            Ordering::Greater => self.shrink_lines(lines),
            Ordering::Equal => (),
        }

        // wmux: a height change is no output (`break_before_input`).
        self.input_row = input.map(|input| InputRow {
            cursor: (self.cursor.point, pending_wrap),
            line: self.line_number(self.cursor.point.line),
            ..input
        });

        match self.columns.cmp(&columns) {
            Ordering::Less => self.grow_columns(reflow, columns),
            Ordering::Greater => self.shrink_columns(reflow, columns),
            Ordering::Equal => (),
        }

        // Restore template cell.
        self.cursor.template = template;
    }

    /// Add lines to the visible area.
    ///
    /// Alacritty keeps the cursor at the bottom of the terminal as long as there
    /// is scrollback available. Once scrollback is exhausted, new lines are
    /// simply added to the bottom of the screen.
    fn grow_lines<D>(&mut self, target: usize)
    where
        T: ResetDiscriminant<D>,
        D: PartialEq,
    {
        let lines_added = target - self.lines;

        // wmux: xterm pulls history rows down only while the cursor is on the
        // bottom row; otherwise it adds blank rows below and history stays put
        // (Buffer.ts resize, rows grow). Growing the window takes rows from the
        // top of history and leaves blank rows at its far end; rotating by the
        // rows added brings those blank rows to the bottom instead, so no
        // history row is lost even at the scrollback cap. Under ConPTY's rules
        // xterm never pulls history down (`windowsPty` set), wherever the cursor is.
        if self.conpty_rows || self.cursor.point.line.0 + 1 < self.lines as i32 {
            self.raw.grow_visible_lines(target);
            self.lines = target;
            self.raw.rotate(-(lines_added as isize));
            for line in (target - lines_added)..target {
                self.raw[Line(line as i32)].reset(&self.cursor.template);
            }
            return;
        }

        // Need to resize before updating buffer.
        self.raw.grow_visible_lines(target);
        self.lines = target;

        let history_size = self.history_size();
        let from_history = min(history_size, lines_added);

        // Move existing lines up for every line that couldn't be pulled from history.
        if from_history != lines_added {
            let delta = lines_added - from_history;
            self.scroll_up(&(Line(0)..Line(target as i32)), delta);
        }

        // Move cursor down for every line pulled from history.
        self.saved_cursor.point.line += from_history;
        self.cursor.point.line += from_history;

        self.display_offset = self.display_offset.saturating_sub(lines_added);
        self.decrease_scroll_limit(lines_added);
    }

    /// Remove lines from the visible area.
    ///
    /// The behavior in Terminal.app and iTerm.app is to keep the cursor at the
    /// bottom of the screen. This is achieved by pushing history "out the top"
    /// of the terminal window.
    ///
    /// Alacritty takes the same approach.
    fn shrink_lines<D>(&mut self, target: usize)
    where
        T: ResetDiscriminant<D>,
        D: PartialEq,
    {
        // Scroll up to keep content inside the window.
        let required_scrolling = (self.cursor.point.line.0 as usize + 1).saturating_sub(target);
        if required_scrolling > 0 {
            self.scroll_up(&(Line(0)..Line(self.lines as i32)), required_scrolling);

            // Clamp cursors to the new viewport size.
            self.cursor.point.line = min(self.cursor.point.line, Line(target as i32 - 1));
        }

        // Clamp saved cursor, since only primary cursor is scrolled into viewport.
        self.saved_cursor.point.line = min(self.saved_cursor.point.line, Line(target as i32 - 1));

        // wmux: the rows below the cursor are dropped. xterm pops them, and
        // with them the wrapped flag of the first one (`Buffer.ts` `resize`,
        // the rows shrink branch): the row now at the bottom no longer
        // continues into anything, so its wrap flag goes too.
        let dropped_below = (self.lines - target).saturating_sub(required_scrolling);

        self.raw.rotate((self.lines - target) as isize);
        self.raw.shrink_visible_lines(target);
        self.lines = target;

        // Through `take_wrap`: a cell write would count the whole row as
        // written and drop the empty run an erase left there.
        if dropped_below > 0 {
            self[Line(target as i32 - 1)].take_wrap();
        }
    }

    /// Grow number of columns in each row, reflowing if necessary.
    fn grow_columns(&mut self, reflow: bool, columns: usize) {
        let conpty = (reflow && self.conpty_rows).then(|| self.before_conpty_reflow(columns));
        let cursor_paragraph = self.cursor_paragraph();
        // wmux: what xterm's widening reads (see the end of this function).
        let history_before = self.history_size();
        let total_before = self.total_lines();
        let cursor_line_before = self.cursor.point.line;
        let saved_line_before = self.saved_cursor.point.line;
        // Check if a row needs to be wrapped.
        let should_reflow = |row: &Row<T>| -> bool {
            let len = Column(row.len());
            reflow && len.0 > 0 && len < columns && row[len - 1].flags().contains(Flags::WRAPLINE)
        };

        self.columns = columns;

        // wmux: every vector below reserves fallibly (`wmux_alloc`).
        let mut reversed: Vec<Row<T>> = wmux_alloc::with_capacity(self.raw.len(), REFLOW);
        let mut cursor_line_delta = 0;

        // Remove the linewrap special case, by moving the cursor outside of the grid.
        if self.cursor.input_needs_wrap && reflow {
            self.cursor.input_needs_wrap = false;
            self.cursor.point.column += 1;
        }

        let mut rows = self.raw.take_all();

        for (i, mut row) in rows.drain(..).enumerate().rev() {
            if reflow && cursor_paragraph.contains(&i) {
                Self::resize_cursor_row(&mut row, columns, false);
                wmux_alloc::push(&mut reversed, row, REFLOW);
                continue;
            }
            // Check if reflowing should be performed.
            let last_row = match reversed.last_mut() {
                Some(last_row) if should_reflow(last_row) => last_row,
                _ => {
                    wmux_alloc::push(&mut reversed, row, REFLOW);
                    continue;
                },
            };

            // Remove wrap flag before appending additional cells.
            if let Some(cell) = last_row.last_mut() {
                cell.flags_mut().remove(Flags::WRAPLINE);
            }

            // Remove leading spacers when reflowing wide char to the previous line.
            let mut last_len = last_row.len();
            if last_len >= 1
                && last_row[Column(last_len - 1)].flags().contains(Flags::LEADING_WIDE_CHAR_SPACER)
            {
                last_row.shrink(last_len - 1);
                last_len -= 1;
            }

            // Don't try to pull more cells from the next line than available.
            let mut num_wrapped = columns - last_len;
            let len = min(row.len(), num_wrapped);

            // Insert leading spacer when there's not enough room for reflowing wide char.
            let mut cells = if row[Column(len - 1)].flags().contains(Flags::WIDE_CHAR) {
                num_wrapped -= 1;

                let mut cells = row.front_split_off(len - 1);

                let mut spacer = T::default();
                spacer.flags_mut().insert(Flags::LEADING_WIDE_CHAR_SPACER);
                wmux_alloc::push(&mut cells, spacer, ROW);

                cells
            } else {
                row.front_split_off(len)
            };

            // Add removed cells to previous row and reflow content.
            last_row.append(&mut cells);

            let cursor_buffer_line = self.lines - self.cursor.point.line.0 as usize - 1;

            if i == cursor_buffer_line && reflow && conpty.is_none() {
                // Resize cursor's line and reflow the cursor if necessary.
                let mut target = self.cursor.point.sub(self, Boundary::Cursor, num_wrapped);

                // Clamp to the last column, if no content was reflown with the cursor.
                if target.column.0 == 0 && row.is_clear() {
                    self.cursor.input_needs_wrap = true;
                    target = target.sub(self, Boundary::Cursor, 1);
                }
                self.cursor.point.column = target.column;

                // Get required cursor line changes. Since `num_wrapped` is smaller than `columns`
                // this will always be either `0` or `1`.
                let line_delta = self.cursor.point.line - target.line;

                if line_delta != 0 && row.is_clear() {
                    continue;
                }

                cursor_line_delta += line_delta.0 as usize;
            } else if row.is_clear() {
                if i < self.display_offset {
                    // Since we removed a line, rotate down the viewport.
                    self.display_offset = self.display_offset.saturating_sub(1);
                }

                // Rotate cursor down if content below them was pulled from history.
                if i < cursor_buffer_line {
                    self.cursor.point.line += 1;
                }

                // Don't push line into the new buffer.
                continue;
            }

            if let Some(cell) = last_row.last_mut() {
                // Set wrap flag if next line still has cells.
                cell.flags_mut().insert(Flags::WRAPLINE);
            }

            wmux_alloc::push(&mut reversed, row, REFLOW);
        }

        if let Some(conpty) = conpty {
            for row in reversed.iter_mut() {
                row.grow(columns);
            }
            self.finish_conpty_reflow(reversed, conpty);
            return;
        }

        let removed = total_before.saturating_sub(reversed.len());

        // Make sure we have at least the viewport filled.
        if reversed.len() < self.lines {
            let delta = (self.lines - reversed.len()) as i32;
            self.cursor.point.line = max(self.cursor.point.line - delta, Line(0));
            let lines = self.lines;
            wmux_alloc::resize_with(&mut reversed, lines, || Row::new(columns), REFLOW);
        }

        // Pull content down to put cursor in correct position, or move cursor up if there's no
        // more lines to delete below the cursor.
        if cursor_line_delta != 0 {
            let cursor_buffer_line = self.lines - self.cursor.point.line.0 as usize - 1;
            let available = min(cursor_buffer_line, reversed.len() - self.lines);
            let overflow = cursor_line_delta.saturating_sub(available);
            reversed.truncate(reversed.len() + overflow - cursor_line_delta);
            self.cursor.point.line = max(self.cursor.point.line - overflow, Line(0));
        }

        // Reverse iterator and fill all rows that are still too short.
        let mut new_raw = wmux_alloc::with_capacity(reversed.len(), REFLOW);
        for mut row in reversed.drain(..).rev() {
            if row.len() < columns {
                // wmux: without reflow (the alternate screen) xterm keeps a
                // soft-wrapped line wrapped across a width change; the flag
                // moves to the new last cell here.
                let wrapped = !reflow && row.take_wrap();
                // The cells xterm's line held: the visible ones and those kept
                // past the width. The rest of the row is new, never written.
                let held = row.len() + row.hidden_len();
                row.grow(columns);
                if wrapped {
                    if held < columns {
                        row.set_empty_from(held);
                    }
                    row.put_wrap();
                }
            }
            wmux_alloc::push(&mut new_raw, row, REFLOW);
        }

        self.raw.replace_inner(new_raw);

        // Clamp display offset in case lines above it got merged.
        self.display_offset = min(self.display_offset, self.history_size());

        // wmux: xterm counts every row the reflow removed, above or below the
        // cursor, and moves its cursor row by its own rule, not with its
        // content (Buffer.ts `_reflowLargerAdjustViewport`). Each removed row
        // first takes one history row, then moves the cursor up one row while
        // it is below the top. The saved cursor (`savedY`, absolute there)
        // moves up by every removed row, which on this screen-relative line
        // is the same rule.
        if reflow {
            let up = removed.saturating_sub(history_before) as i32;
            self.cursor.point.line = max(cursor_line_before - up, Line(0));
            self.saved_cursor.point.line = max(saved_line_before - up, Line(0));
        }
    }

    /// Shrink number of columns in each row, reflowing if necessary.
    fn shrink_columns(&mut self, reflow: bool, columns: usize) {
        let conpty = (reflow && self.conpty_rows).then(|| self.before_conpty_reflow(columns));
        let cursor_paragraph = self.cursor_paragraph();
        // wmux: what xterm's narrowing reads (see the end of this function).
        let history_before = self.history_size();
        let total_before = self.total_lines();
        let cursor_line_before = self.cursor.point.line;
        let cursor_column_before = self.cursor.point.column;
        let saved_line_before = self.saved_cursor.point.line;
        let old_columns = self.columns;
        self.columns = columns;

        // Remove the linewrap special case, by moving the cursor outside of the grid.
        if self.cursor.input_needs_wrap && reflow {
            self.cursor.input_needs_wrap = false;
            self.cursor.point.column += 1;
        }

        // wmux: every vector below reserves fallibly (`wmux_alloc`).
        let mut new_raw = wmux_alloc::with_capacity(self.raw.len(), REFLOW);
        let mut buffered: Option<Vec<T>> = None;

        let mut rows = self.raw.take_all();
        // wmux: which rows start with a fullwidth glyph (the row below index i is i - 1).
        let starts_wide: Vec<bool> = wmux_alloc::collect(
            rows.iter().map(|r| r.len() > 0 && r[Column(0)].flags().contains(Flags::WIDE_CHAR)),
            REFLOW,
        );
        // wmux: the paragraphs xterm leaves as they are, and whether its
        // narrowing drops rows of one it reflowed (`narrowing_plan`).
        let plan = if reflow && conpty.is_none() {
            narrowing_plan(&rows, old_columns, columns, self.lines, self.max_scroll_limit,
                cursor_line_before.0.max(0) as usize, &cursor_paragraph)
        } else {
            NarrowingPlan::default()
        };
        // xterm reflows the cursor's paragraph like any other once its cursor
        // row moved off it: the cursor does not shape the reflow then (its row
        // and column are set below, as xterm sets them).
        if plan.cursor_reflowed {
            self.cursor.point.column = Column(0);
        }
        let unreflowed = |i: usize| {
            plan.skipped.iter().any(|range| range.contains(&i))
                || (!plan.cursor_reflowed && cursor_paragraph.contains(&i))
        };
        // wmux: which rows wrap on, and which are longer than the new width by
        // xterm's trimmed length: what makes xterm reflow a paragraph.
        let wraps_on: Vec<bool> = wmux_alloc::collect(
            rows.iter().map(|r| {
                old_columns > 0
                    && r.len() >= old_columns
                    && r[Column(old_columns - 1)].flags().contains(Flags::WRAPLINE)
            }),
            REFLOW,
        );
        let long: Vec<bool> =
            wmux_alloc::collect(rows.iter().map(|r| trimmed_length(r) > columns), REFLOW);
        // The rows of the paragraph being walked.
        let mut paragraph_rows = 0usize;
        for (i, mut row) in rows.drain(..).enumerate().rev() {
            paragraph_rows += 1;
            let paragraph_ends = i == 0 || !wraps_on[i];
            if reflow && unreflowed(i) {
                Self::resize_cursor_row(&mut row, columns, i > 0 && starts_wide[i - 1]);
                wmux_alloc::push(&mut new_raw, row, REFLOW);
                if paragraph_ends {
                    paragraph_rows = 0;
                }
                continue;
            }
            // wmux: without reflow (the alternate screen) xterm keeps a line's
            // cells past the narrower width; a later widen shows them again.
            if !reflow {
                // The wrap flag stays with the line, on its new last cell.
                let wrapped = row.take_wrap();
                row.hide_past(columns);
                if wrapped {
                    row.put_wrap();
                }
                wmux_alloc::push(&mut new_raw, row, REFLOW);
                continue;
            }
            // Append lines left over from the previous row.
            if let Some(buffered) = buffered.take() {
                // Add a column for every cell added before the cursor, if it goes beyond the new
                // width it is then later reflown.
                let cursor_buffer_line = self.lines - self.cursor.point.line.0 as usize - 1;
                if i == cursor_buffer_line {
                    self.cursor.point.column += buffered.len();
                }

                row.append_front(buffered);
            }

            loop {
                // Remove all cells which require reflowing.
                let mut wrapped = match row.shrink(columns) {
                    Some(wrapped) if reflow => wrapped,
                    _ => {
                        let cursor_buffer_line = self.lines - self.cursor.point.line.0 as usize - 1;
                        if reflow && i == cursor_buffer_line && self.cursor.point.column > columns {
                            // If there are empty cells before the cursor, we assume it is explicit
                            // whitespace and need to wrap it like normal content.
                            Vec::new()
                        } else {
                            // Since it fits, just push the existing line without any reflow.
                            wmux_alloc::push(&mut new_raw, row, REFLOW);
                            break;
                        }
                    },
                };

                // Insert spacer if a wide char would be wrapped into the last column.
                if row.len() >= columns
                    && row[Column(columns - 1)].flags().contains(Flags::WIDE_CHAR)
                {
                    let mut spacer = T::default();
                    spacer.flags_mut().insert(Flags::LEADING_WIDE_CHAR_SPACER);

                    let wide_char = mem::replace(&mut row[Column(columns - 1)], spacer);
                    wmux_alloc::reserve(&mut wrapped, 1, ROW);
                    wrapped.insert(0, wide_char);
                }

                // Remove wide char spacer before shrinking.
                let len = wrapped.len();
                if len > 0 && wrapped[len - 1].flags().contains(Flags::LEADING_WIDE_CHAR_SPACER) {
                    if len == 1 {
                        row[Column(columns - 1)].flags_mut().insert(Flags::WRAPLINE);
                        wmux_alloc::push(&mut new_raw, row, REFLOW);
                        break;
                    } else {
                        // Remove the leading spacer from the end of the wrapped row.
                        wrapped[len - 2].flags_mut().insert(Flags::WRAPLINE);
                        wrapped.truncate(len - 1);
                    }
                }

                wmux_alloc::push(&mut new_raw, row, REFLOW);

                // Set line as wrapped if cells got removed.
                if let Some(cell) = new_raw.last_mut().and_then(|r| r.last_mut()) {
                    cell.flags_mut().insert(Flags::WRAPLINE);
                }

                if wrapped
                    .last()
                    .map(|c| c.flags().contains(Flags::WRAPLINE) && i >= 1)
                    .unwrap_or(false)
                    && wrapped.len() < columns
                {
                    // Make sure previous wrap flag doesn't linger around.
                    if let Some(cell) = wrapped.last_mut() {
                        cell.flags_mut().remove(Flags::WRAPLINE);
                    }

                    // Add removed cells to start of next row.
                    buffered = Some(wrapped);
                    break;
                } else {
                    // Reflow cursor if a line below it is deleted.
                    let cursor_buffer_line = self.lines - self.cursor.point.line.0 as usize - 1;
                    if (i == cursor_buffer_line && self.cursor.point.column < columns)
                        || i < cursor_buffer_line
                    {
                        self.cursor.point.line = max(self.cursor.point.line - 1, Line(0));
                    }

                    // Reflow the cursor if it is on this line beyond the width.
                    if i == cursor_buffer_line && self.cursor.point.column >= columns {
                        // Since only a single new line is created, we subtract only `columns`
                        // from the cursor instead of reflowing it completely.
                        self.cursor.point.column -= columns;
                    }

                    // Make sure new row is at least as long as new width.
                    let occ = wrapped.len();
                    if occ < columns {
                        wmux_alloc::resize_with(&mut wrapped, columns, T::default, ROW);
                    }
                    row = Row::from_vec(wrapped, occ);

                    if i < self.display_offset {
                        // Since we added a new line, rotate up the viewport.
                        self.display_offset += 1;
                    }
                }
            }
            // wmux: xterm nulls the cell right after the content of a line it
            // reflowed (`_reflowSmaller`, "Null out the end of the line ends"):
            // on the paragraph's last row that cell loses the background an
            // erase left there. It stays in the row's empty run.
            if paragraph_ends {
                if paragraph_rows > 1 || long[i] {
                    if let Some(last) = new_raw.last_mut() {
                        let length = trimmed_length(last);
                        if length < columns {
                            last.null_at(length);
                        }
                    }
                }
                paragraph_rows = 0;
            }
        }

        if let Some(conpty) = conpty {
            self.finish_conpty_reflow(new_raw, conpty);
            return;
        }

        // Reverse iterator and use it as the new grid storage.
        let mut reversed: Vec<Row<T>> = wmux_alloc::collect(new_raw.drain(..).rev(), REFLOW);
        let added = reversed.len().saturating_sub(total_before);
        let last = Line(self.lines as i32 - 1);
        let kept = if reflow && history_before == 0 {
            min(added, (last.0 - cursor_line_before.0).max(0) as usize)
        } else {
            0
        };
        // The rows kept on screen below are dropped from the bottom, so keep
        // them past the history cap here.
        reversed.truncate(self.max_scroll_limit + self.lines + kept);
        self.raw.replace_inner(reversed);

        // wmux: xterm counts every row the reflow added, above or below the
        // cursor, and moves its cursor row by its own rule, not with its
        // content (Buffer.ts `_reflowSmaller`, the viewport adjustment). With
        // no history it moves the cursor down one row per added row while
        // there is room, dropping the bottom row each time; the rest goes to
        // history. With history it leaves the cursor row as it was. The saved
        // cursor moves down with the room used (`savedY` is absolute there).
        if reflow {
            if history_before == 0 {
                if kept > 0 {
                    // Bring the rows pushed into history back on screen and
                    // drop as many from the bottom, as xterm pops them.
                    self.raw.rotate(kept as isize);
                    self.raw.shrink_lines(kept);
                }
                self.cursor.point.line = cursor_line_before + kept;
                self.saved_cursor.point.line = min(saved_line_before + kept, last);
            } else {
                self.cursor.point.line = cursor_line_before;
            }
            // wmux: xterm's saved row moves down by every added row, also
            // those trimmed at the cap or clipped at the last row above; here
            // it moves only with the rows kept on screen and the history's
            // growth. The snapshot moves it xterm's way (`native_core.rs`,
            // the column step of `resize`).
            self.narrowing_added = added;
            self.narrowing_clipped = plan.clips_reflowed;
        }

        // Clamp display offset in case some lines went off.
        self.display_offset = min(self.display_offset, self.history_size());

        // wmux: the cursor paragraph was not reflowed. xterm clamps its cursor
        // and clears pending wrap after a shrink, even if older lines reflowed.
        // (xterm keeps its column through the reflow and clamps it.)
        self.cursor.point.column = min(cursor_column_before, Column(columns - 1));
        self.cursor.input_needs_wrap = false;

        // Clamp the saved cursor to the grid.
        self.saved_cursor.point.column = min(self.saved_cursor.point.column, Column(columns - 1));
    }
}

/// wmux: what `finish_conpty_reflow` needs from before the reflow.
struct ConptyReflow {
    /// The cursor as a cell of its paragraph, and that it waits to wrap.
    cursor: usize,
    pending_wrap: bool,
    /// The cells in front of the row the input is in (`InputRow::offset`).
    input: usize,
    /// The cell of it the prompt ended at (`Grid::prompt`), if in this paragraph.
    prompt: Option<usize>,
    /// The paragraphs below the cursor's.
    below: usize,
    /// The paragraphs on the screen below its top one, that one's rows for
    /// ConPTY, and the cursor's row in it when it is there.
    below_top: usize,
    top_rows: usize,
    top_cursor_row: Option<usize>,
}

/// wmux: does the row go on in the next one?
fn wraps<T: GridCell>(row: &Row<T>) -> bool {
    row.last().is_some_and(|cell| cell.flags().contains(Flags::WRAPLINE))
}

/// wmux: up to the last cell that is not blank, whatever its colours.
fn text_length<T: GridCell>(row: &Row<T>) -> usize {
    match (0..row.len()).rev().find(|&x| !row[Column(x)].is_blank()) {
        Some(x) if row[Column(x)].flags().contains(Flags::WIDE_CHAR) => x + 2,
        Some(x) => x + 1,
        None => 0,
    }
}

/// wmux: the cells a row gives to its paragraph, which goes on in the next one:
/// a fullwidth glyph that did not fit leaves its last cell out.
fn wrapped_length<T: GridCell>(row: &Row<T>) -> usize {
    let spacer =
        row.last().is_some_and(|cell| cell.flags().contains(Flags::LEADING_WIDE_CHAR_SPACER));
    row.len() - usize::from(spacer)
}

/// wmux: a width change on a ConPTY pane, as ConPTY does it. The rule and its
/// reasons are in src/shared/terminal/conptyReflow.ts, which does the same to
/// xterm.js; the parity suites compare the two.
impl<T: GridCell + Default + PartialEq> Grid<T> {
    fn before_conpty_reflow(&mut self, columns: usize) -> ConptyReflow {
        let lines = self.lines as i32;
        let cursor = self.cursor.point;
        let pending_wrap = mem::take(&mut self.cursor.input_needs_wrap);
        let cursor_column = cursor.column.0 + usize::from(pending_wrap);

        // Trailing blanks never wrap onto a row of their own.
        for line in (self.topmost_line().0..lines).map(Line) {
            if wraps(&self[line]) {
                continue;
            }
            let alone = line <= self.topmost_line() || !wraps(&self[line - 1i32]);
            let end = trimmed_length(&self[line]);
            if alone && end <= columns {
                continue;
            }
            let mut text = text_length(&self[line]);
            if line == cursor.line {
                text = max(text, cursor_column);
            }
            let from = if alone { max(text, columns) } else { text };
            if from < self.columns && end > from {
                self[line].blank_from(from);
            }
        }

        let mut start = cursor.line;
        let mut offset = cursor_column;
        while start > self.topmost_line() && wraps(&self[start - 1i32]) {
            start -= 1i32;
            offset += wrapped_length(&self[start]);
        }

        // The input's row as the last output left it, over any number of resizes.
        let untouched = self.input_row.filter(|input| self.is_untouched(input, pending_wrap));
        let input = match (untouched, self.prompt) {
            (Some(input), _) => input.offset,
            // The cursor is in front of the input: no break.
            (None, Some((line, cell)))
                if line == self.line_number(start) && offset < cell => 0,
            // The row the prompt ended in.
            (None, Some((line, cell))) if line == self.line_number(start) => {
                let (mut line, mut row) = (start, 0);
                while line < cursor.line && row + wrapped_length(&self[line]) <= cell {
                    row += wrapped_length(&self[line]);
                    line += 1i32;
                }
                row
            },
            _ => offset - cursor_column,
        };
        let prompt = self.prompt.filter(|&(line, _)| line == self.line_number(start));

        // A paragraph that began in the history begins at the top of the screen
        // for ConPTY.
        let (mut top_rows, mut column, mut top_cursor_row) = (0, 0, None);
        for line in (0..lines).map(Line) {
            let row = &self[line];
            let more = wraps(row) && line.0 + 1 < lines;
            let mut cells = if more { wrapped_length(row) } else { trimmed_length(row) };
            if line == cursor.line && !more && !pending_wrap {
                cells = max(cells, cursor_column + 1);
            }
            for x in 0..cells {
                let flags = row[Column(x)].flags();
                if flags.contains(Flags::WIDE_CHAR_SPACER) {
                    continue;
                }
                let width = if flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 };
                if column + width > columns {
                    top_rows += 1;
                    column = 0;
                }
                if line == cursor.line && x == cursor_column {
                    top_cursor_row = Some(top_rows);
                }
                column += width;
            }
            if line == cursor.line && top_cursor_row.is_none() {
                top_cursor_row = Some(top_rows);
            }
            if !more {
                break;
            }
        }

        let paragraphs = |from: i32| {
            (from..lines).filter(|&l| l + 1 == lines || !wraps(&self[Line(l)])).count()
        };
        let below = paragraphs(cursor.line.0) - 1;
        let below_top = paragraphs(0) - 1;
        // The reflow itself must not move the cursor.
        self.cursor.point = Point::new(self.bottommost_line(), Column(0));
        ConptyReflow {
            cursor: offset,
            pending_wrap,
            input,
            prompt: prompt.map(|(_, cell)| cell),
            below,
            below_top,
            top_rows: top_rows + 1,
            top_cursor_row,
        }
    }

    /// `rows`: the reflowed rows, the oldest first.
    fn finish_conpty_reflow(&mut self, mut rows: Vec<Row<T>>, before: ConptyReflow) {
        let columns = self.columns;
        // The last row of the paragraph with `below` paragraphs under it.
        let paragraph_end = |rows: &[Row<T>], below: usize| {
            (0..rows.len())
                .rev()
                .filter(|&i| i + 1 == rows.len() || !wraps(&rows[i]))
                .nth(below)
                .unwrap_or(0)
        };

        let mut row = paragraph_end(&rows, before.below);
        while row > 0 && wraps(&rows[row - 1]) {
            row -= 1;
        }
        let start = row;
        let mut column = before.cursor;
        loop {
            let more = wraps(&rows[row]) && row + 1 < rows.len();
            let cells = if more { wrapped_length(&rows[row]) } else { columns };
            if column < cells || (!more && before.pending_wrap && column == columns) {
                break;
            }
            if !more {
                // The cell under the cursor counts as text: it wraps too.
                rows[row].put_wrap();
                wmux_alloc::reserve(&mut rows, 1, REFLOW);
                rows.insert(row + 1, Row::new(columns));
            }
            column -= cells;
            row += 1;
        }

        // ConPTY has no history: its rows begin with the screen's.
        let conpty_row = before.top_cursor_row.unwrap_or_else(|| {
            row + before.top_rows - (paragraph_end(&rows, before.below_top) + 1)
        });
        let last = (row..rows.len()).rev().find(|&i| text_length(&rows[i]) > 0).unwrap_or(row);
        // More rows than the screen has: the top ones leave it, but never the cursor's.
        let needed = conpty_row + last - row + 1;
        let line = min(conpty_row - min(conpty_row, needed.saturating_sub(self.lines)), row);

        let total = row - line + self.lines;
        wmux_alloc::resize_with(&mut rows, total, || Row::new(columns), REFLOW);
        let gone = total.saturating_sub(self.max_scroll_limit + self.lines);
        self.raw.replace_inner(wmux_alloc::collect(rows.drain(gone..).rev(), REFLOW));

        self.cursor.point = Point::new(Line(line as i32), Column(min(column, columns - 1)));
        self.cursor.input_needs_wrap = column == columns;
        // ConPTY's saved cursor stays where it is on the screen.
        self.saved_cursor.point.column = min(self.saved_cursor.point.column, Column(columns - 1));
        self.display_offset = min(self.display_offset, self.history_size());
        // `start` counts from the oldest row, `gone` of which leave.
        self.dropped += gone;
        self.prompt = before.prompt.map(|cell| (start + self.dropped - gone, cell));
        self.input_row = Some(InputRow {
            offset: before.input,
            cursor: (self.cursor.point, self.cursor.input_needs_wrap),
            line: self.line_number(self.cursor.point.line),
        });
    }

    /// The shell places the cursor (CSI H): the first time in a paragraph, it
    /// stands where the prompt ended (`notePrompt` in conptyReflow.ts).
    pub(crate) fn note_prompt(&mut self, home: bool) {
        if home {
            self.prompt = None; // a screen is begun anew, there is no input here
            return;
        }
        let mut line = self.cursor.point.line;
        let mut cell = self.cursor.point.column.0 + usize::from(self.cursor.input_needs_wrap);
        for rows in 0.. {
            if line == self.topmost_line() || !wraps(&self[line - 1i32]) {
                break;
            }
            // The rows a prompt with its input may span.
            if rows == 50 {
                return;
            }
            line -= 1i32;
            cell += wrapped_length(&self[line]);
        }
        let line = self.line_number(line);
        // At cell 0 no prompt ended: PSReadLine parks the cursor on the next
        // row when the input fills one.
        if cell > 0 && self.prompt.is_none_or(|(noted, _)| noted != line) {
            self.prompt = Some((line, cell));
        }
    }

    /// The screen was erased, and the prompt with it.
    pub(crate) fn forget_prompt(&mut self) {
        self.prompt = None;
        self.input_row = None;
    }

    /// Counted from the first line there ever was, so it stays with a line.
    fn line_number(&self, line: Line) -> usize {
        self.dropped + (line.0 + self.history_size() as i32) as usize
    }

    fn is_untouched(&self, input: &InputRow, pending_wrap: bool) -> bool {
        input.cursor == (self.cursor.point, pending_wrap)
            && input.line == self.line_number(self.cursor.point.line)
    }

    /// The first cursor question after a resize, with nothing written in
    /// between: the row the input is in gets its own row back. The reason is at
    /// `breakBeforeInput` in src/shared/terminal/conptyReflow.ts.
    pub(crate) fn break_before_input(&mut self) {
        let Some(input) = self.input_row.take() else { return };
        let pending_wrap = self.cursor.input_needs_wrap;
        if !self.is_untouched(&input, pending_wrap) {
            return;
        }
        let columns = self.columns;
        let cursor_line = self.cursor.point.line;
        let cursor_column = self.cursor.point.column.0 + usize::from(pending_wrap);
        let mut from = cursor_line;
        while from > self.topmost_line() && wraps(&self[from - 1i32]) {
            from -= 1i32;
        }
        let mut column = input.offset;
        while from < cursor_line && column >= wrapped_length(&self[from]) {
            column -= wrapped_length(&self[from]);
            from += 1i32;
        }
        if column == 0 || column >= columns {
            return; // it begins a row already
        }

        let history = self.history_size();
        let index = |line: Line| (line.0 + history as i32) as usize;
        let (from, cursor_row) = (index(from), index(cursor_line));
        let mut rows: Vec<Row<T>> = wmux_alloc::collect(self.raw.take_all().drain(..).rev(), REFLOW);
        let mut end = from;
        while end + 1 < rows.len() && wraps(&rows[end]) {
            end += 1;
        }

        let mut moved: Vec<Vec<T>> = Vec::new();
        let mut cells: Vec<T> = wmux_alloc::with_capacity(columns, ROW);
        let mut cursor = (0, 0);
        for y in from..=end {
            let length = if y < end { wrapped_length(&rows[y]) } else { trimmed_length(&rows[y]) };
            rows[y].take_wrap();
            let start = if y == from { column } else { 0 };
            let stop = if y == cursor_row { max(length, min(cursor_column, columns)) } else { length };
            for x in start..stop {
                let flags = *rows[y][Column(x)].flags();
                let width = if flags.contains(Flags::WIDE_CHAR) { 2 } else { 1 };
                if !flags.contains(Flags::WIDE_CHAR_SPACER) && cells.len() + width > columns {
                    if cells.len() < columns {
                        let mut spacer = T::default();
                        spacer.flags_mut().insert(Flags::LEADING_WIDE_CHAR_SPACER);
                        cells.push(spacer);
                    }
                    let next = wmux_alloc::with_capacity(columns, ROW);
                    wmux_alloc::push(&mut moved, mem::replace(&mut cells, next), REFLOW);
                }
                if y == cursor_row && x == cursor_column {
                    cursor = (moved.len(), cells.len());
                }
                cells.push(mem::take(&mut rows[y][Column(x)]));
            }
            if y == cursor_row && cursor_column >= length {
                cursor = (moved.len(), cells.len());
            }
        }
        wmux_alloc::push(&mut moved, cells, REFLOW);
        if cursor.1 == columns && !pending_wrap {
            wmux_alloc::push(&mut moved, Vec::new(), REFLOW);
            cursor = (moved.len() - 1, 0);
        }
        rows[from].blank_from(column);

        let count = moved.len();
        let mut below = wmux_alloc::split_off(&mut rows, end + 1, REFLOW);
        rows.truncate(from + 1);
        for (i, mut cells) in moved.into_iter().enumerate() {
            let occ = cells.len();
            wmux_alloc::resize_with(&mut cells, columns, T::default, ROW);
            let mut row = Row::from_vec(cells, occ);
            if i + 1 < count {
                row.put_wrap();
            }
            wmux_alloc::push(&mut rows, row, REFLOW);
        }
        wmux_alloc::append(&mut rows, &mut below, REFLOW);

        // At the cap the oldest rows leave. Then blank rows below make room, then
        // the top row leaves the screen.
        let gone = rows.len().saturating_sub(self.max_scroll_limit + self.lines);
        rows.drain(..gone);
        let row = (from + 1 + cursor.0).saturating_sub(gone);
        let mut base = max(history.saturating_sub(gone), (row + 1).saturating_sub(self.lines));
        while rows.len() > base + self.lines && rows.last().is_some_and(|row| text_length(row) == 0) {
            rows.pop();
        }
        base = max(base, rows.len() - self.lines);
        self.raw.replace_inner(wmux_alloc::collect(rows.drain(..).rev(), REFLOW));
        // `from` counts from the oldest row, `gone` of which have left.
        self.dropped += gone;
        self.prompt = self.prompt.map(|(_, cell)| {
            (from + 1 + self.dropped - gone, cell.saturating_sub(input.offset))
        });
        self.cursor.point = Point::new(Line((row - base) as i32), Column(min(cursor.1, columns - 1)));
        self.cursor.input_needs_wrap = cursor.1 == columns;
        self.display_offset = min(self.display_offset, self.history_size());
    }
}

/// wmux: what xterm's narrowing does that this grid's reflow alone does not
/// (`Buffer.ts` `_reflowSmaller`, lines 369-490 in 6.1.0-beta.336), read
/// before the reflow runs. Row indices count from the bottom row, as storage
/// does.
#[derive(Default)]
struct NarrowingPlan {
    /// Paragraphs xterm leaves unreflowed: the one its cursor row is in when
    /// it reaches it.
    skipped: Vec<std::ops::RangeInclusive<usize>>,
    /// xterm reflows the cursor's own paragraph: its cursor row had moved
    /// off it by then.
    cursor_reflowed: bool,
    /// xterm drops rows of a paragraph it reflowed.
    clips_reflowed: bool,
}

/// xterm walks the paragraphs from the bottom and leaves the one its cursor
/// row is in unreflowed (`reflowCursorLine` false). Every row a lower
/// paragraph adds moves that row down first: with no history the cursor
/// moves down while there is room, dropping the buffer's last row each time
/// (`lines.pop()`); otherwise the viewport moves down (`ybase++`). So the row
/// it skips can be another paragraph below the cursor's, and the cursor's
/// own can be reflowed. The rows it drops are the last ones before any new
/// row is inserted: where one belongs to a paragraph it reflowed, xterm keeps
/// that paragraph's new rows and loses its first ones, which this grid's
/// reflow does not do (`clips_reflowed`, refused by the snapshot).
fn narrowing_plan<T: GridCell>(
    rows: &[Row<T>],
    old: usize,
    columns: usize,
    lines: usize,
    max_scroll_limit: usize,
    cursor_line: usize,
    cursor_paragraph: &std::ops::RangeInclusive<usize>,
) -> NarrowingPlan {
    let mut plan = NarrowingPlan::default();
    let total = rows.len();
    if old == 0 || lines == 0 || total < lines {
        return plan;
    }
    let wraps = |i: usize| {
        rows[i].len() >= old && rows[i][Column(old - 1)].flags().contains(Flags::WRAPLINE)
    };
    // A paragraph's rows, from the bottom one at `lo`.
    let paragraph = |lo: usize| {
        let mut hi = lo;
        while hi + 1 < total && wraps(hi + 1) {
            hi += 1;
        }
        hi
    };
    // xterm passes over a lone row that fits.
    let reflows = |lo: usize, hi: usize| hi > lo || trimmed_length(&rows[lo]) > columns;
    let max_len = max_scroll_limit + lines;
    // xterm's state: its cursor row, the history above the viewport, the
    // buffer's length less the rows dropped, and the rows it will insert.
    let (mut y, mut ybase, mut len, mut inserted) = (cursor_line, total - lines, total, 0usize);
    let cursor = lines - 1 - cursor_line.min(lines - 1);
    let mut dropped = 0usize;
    let mut reflowed: Vec<(usize, usize)> = Vec::new();
    let mut lo = 0;
    while lo < total {
        let hi = paragraph(lo);
        // Above the cursor nothing is skipped any more, and nothing is dropped
        // once the cursor reached the last row or history exists.
        if lo > cursor && !(ybase == 0 && y + 1 < lines) {
            break;
        }
        if reflows(lo, hi) {
            let at = (total - 1) as isize - (ybase + y) as isize;
            if (lo as isize..=hi as isize).contains(&at) {
                wmux_alloc::push(&mut plan.skipped, lo..=hi, REFLOW);
            } else {
                plan.cursor_reflowed |= cursor_paragraph.contains(&lo);
                // Rows dropped before xterm reached it: it reflows what is left.
                plan.clips_reflowed |= lo < dropped;
                wmux_alloc::push(&mut reflowed, (lo, hi), REFLOW);
                let count = hi - lo + 1;
                let added = new_row_count(&rows[lo..=hi], old, columns).saturating_sub(count);
                let trimmed = if ybase == 0 && y + 1 != len {
                    (y + added).saturating_sub(max_len)
                } else {
                    (len + added).saturating_sub(max_len)
                };
                inserted += added;
                for _ in 0..added.saturating_sub(trimmed) {
                    if ybase == 0 {
                        if y + 1 < lines {
                            y += 1;
                            len -= 1;
                            dropped += 1;
                        } else {
                            ybase += 1;
                        }
                    } else if ybase < min(max_len, len + inserted).saturating_sub(lines) {
                        ybase += 1;
                    }
                }
            }
        }
        lo = hi + 1;
    }
    // A row dropped after, for a paragraph above, can belong to one reflowed below.
    plan.clips_reflowed |= reflowed.iter().any(|&(lo, _)| lo < dropped);
    plan
}

/// xterm's `BufferLine.getTrimmedLength`: up to the last cell with content,
/// a fullwidth glyph counting both its cells. The cells an erase left at the
/// row's edge (`Row::empty_from`) carry no content there, whatever their
/// background: xterm tests content, not the cell's look.
fn trimmed_length<T: GridCell>(row: &Row<T>) -> usize {
    let written = row.empty_from().unwrap_or(row.len());
    match (0..written).rev().find(|&x| !row[Column(x)].is_empty()) {
        Some(x) if row[Column(x)].flags().contains(Flags::WIDE_CHAR) => x + 2,
        Some(x) => x + 1,
        None => 0,
    }
}

/// The rows xterm reflows a paragraph into at `columns`
/// (`reflowSmallerGetNewLineLengths` with `getWrappedLineTrimmedLength`,
/// `BufferReflow.ts`). `para` runs from its bottom row up.
fn new_row_count<T: GridCell>(para: &[Row<T>], old: usize, columns: usize) -> usize {
    let n = para.len();
    let row = |k: usize| &para[n - 1 - k];
    let length = |k: usize| -> usize {
        if k + 1 >= n {
            return trimmed_length(row(n - 1));
        }
        let last = &row(k)[Column(old - 1)];
        let ends_in_null = (last.is_empty()
            || last.flags().contains(Flags::LEADING_WIDE_CHAR_SPACER))
            && !last.flags().contains(Flags::WIDE_CHAR_SPACER);
        let next_starts_wide =
            row(k + 1).len() > 0 && row(k + 1)[Column(0)].flags().contains(Flags::WIDE_CHAR);
        if ends_in_null && next_starts_wide { old - 1 } else { old }
    };
    let needed: usize = (0..n).map(length).sum();
    let (mut src_col, mut src_line, mut available, mut count) = (0usize, 0usize, 0usize, 0usize);
    while available < needed {
        if needed - available < columns {
            count += 1;
            break;
        }
        src_col += columns;
        let line_length = length(src_line);
        if src_col > line_length {
            src_col -= line_length;
            src_line += 1;
        }
        let ends_wide = src_line < n
            && src_col >= 1
            && src_col - 1 < row(src_line).len()
            && row(src_line)[Column(src_col - 1)].flags().contains(Flags::WIDE_CHAR);
        if ends_wide {
            src_col -= 1;
        }
        available += if ends_wide { columns - 1 } else { columns };
        count += 1;
    }
    count
}
