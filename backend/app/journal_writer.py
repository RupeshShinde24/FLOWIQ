import logging
import time
from datetime import datetime, timezone
from pathlib import Path

import openpyxl
from openpyxl.styles import Font, PatternFill, Alignment
from app.config import settings

logger = logging.getLogger(__name__)

class JournalWriter:
    """Handles writing resolved trades to the Trading_Journal.xlsx file."""
    
    def __init__(self):
        self.file_path = settings.JOURNAL_FILE
        self.headers = [
            "Trade ID", "Date", "Instrument", "Direction", 
            "Entry Time", "Entry Price", "Stop Loss", "Take Profit", "Risk/Reward",
            "Trigger Condition", "1m Delta", "DOM Imbalance", "CVD Ratio", "SMA 15m",
            "Exit Time", "Exit Price", "Status", "P&L (Points)", "P&L (%)"
        ]
        self._ensure_file_exists()

    def _ensure_file_exists(self):
        """Creates the Excel file and headers if it doesn't exist."""
        if not self.file_path.exists():
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "Trading Journal"
            
            # Write Headers
            ws.append(self.headers)
            
            # Style Headers
            header_font = Font(bold=True, color="FFFFFF")
            header_fill = PatternFill(start_color="1E222D", end_color="1E222D", fill_type="solid")
            for cell in ws[1]:
                cell.font = header_font
                cell.fill = header_fill
                cell.alignment = Alignment(horizontal="center")
                
            # Adjust column widths
            for i, header in enumerate(self.headers, start=1):
                ws.column_dimensions[openpyxl.utils.get_column_letter(i)].width = max(len(header) + 2, 12)

            wb.save(self.file_path)
            logger.info(f"Created new journal file at {self.file_path}")

    def log_trade(self, signal: dict, exit_price: float, status: str):
        """Appends a resolved trade to the journal."""
        try:
            wb = openpyxl.load_workbook(self.file_path)
            ws = wb.active

            # Parse Entry Time
            entry_ts = signal.get("created_at", time.time())
            entry_dt = datetime.fromtimestamp(entry_ts, tz=timezone.utc)
            entry_date_str = entry_dt.strftime("%Y-%m-%d")
            entry_time_str = entry_dt.strftime("%H:%M:%S")
            
            # Parse Exit Time (now)
            exit_dt = datetime.now(timezone.utc)
            exit_time_str = exit_dt.strftime("%H:%M:%S")

            # Calculate P&L
            entry_price = signal["entry"]
            direction = signal["direction"]
            
            if direction == "BUY":
                pnl_points = exit_price - entry_price
            else:
                pnl_points = entry_price - exit_price
                
            pnl_pct = (pnl_points / entry_price) * 100

            # Generate Trade ID
            trade_id = f"BTC-{entry_dt.strftime('%y%m%d')}-{int(entry_ts)}"

            row_data = [
                trade_id,
                entry_date_str,
                signal["instrument"],
                direction,
                entry_time_str,
                entry_price,
                signal["sl"],
                signal["tp"],
                signal["risk_reward"],
                signal["evidence"],
                signal.get("delta_1m", 0),
                signal.get("dom_imbalance", 0),
                signal.get("cvd_ratio", 0),
                signal.get("sma_15m", 0),
                exit_time_str,
                exit_price,
                status,
                round(pnl_points, 2),
                round(pnl_pct, 2)
            ]

            ws.append(row_data)
            
            # Highlight Win/Loss row
            last_row = ws.max_row
            status_cell = ws.cell(row=last_row, column=17)
            if status == "WIN":
                status_cell.font = Font(color="089981", bold=True) # Green
            elif status == "LOSS":
                status_cell.font = Font(color="F23645", bold=True) # Red

            wb.save(self.file_path)
            logger.info(f"Logged {status} trade to journal: {trade_id} | P&L: {pnl_points:.2f} points")

        except Exception as e:
            logger.error(f"Failed to write to journal: {e}")

journal_writer = JournalWriter()