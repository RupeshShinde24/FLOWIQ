import uvicorn
import webbrowser
from threading import Timer
from app.main import app

def open_browser():
    """Opens the default web browser to the local app URL."""
    webbrowser.open_new("http://127.0.0.1:8000")

if __name__ == "__main__":
    # Open the browser after a 2-second delay to allow the server to start
    Timer(2.0, open_browser).start()
    
    # Start the FastAPI server
    uvicorn.run(app, host="127.0.0.1", port=8000, log_level="info")