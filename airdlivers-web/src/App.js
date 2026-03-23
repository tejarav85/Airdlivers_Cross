import { useState } from "react";
import Register from "./Register";
import Login from "./Login";
import Chat from "./Chat";
import Navbar from "./Navbar";
import MyServices from "./MyServices";

function App() {
  const [token, setToken] = useState(localStorage.getItem("token"));
  const [chatService, setChatService] = useState(localStorage.getItem("chatService") || null);
  const [page, setPage] = useState("home");
  const [showLogin, setShowLogin] = useState(false);
  const [showRegister, setShowRegister] = useState(false);

  const logout = () => {
    localStorage.removeItem("token");
    localStorage.removeItem("chatService");
    setToken(null);
    setChatService(null);
    setPage("home");
  };

  const handleNavClick = (s) => {
    if (s === "my_services") {
      setPage("my_services");
    } else {
      setPage("home");
      if (s) {
        localStorage.setItem("chatService", s);
        setChatService(s);
      }
    }
  };

  const closeChat = () => {
    localStorage.removeItem("chatService");
    setChatService(null);
  };

  return (
    <div>
      <Navbar
        token={token}
        openService={handleNavClick}
        logout={logout}
        openLogin={() => setShowLogin(true)}
        openRegister={() => setShowRegister(true)}
      />

      {token && (
        <Chat
          token={token}
          service={chatService}
          back={closeChat}
        />
      )}

      {page === 'my_services' && token && (
        <MyServices
          token={token}
          onBack={() => setPage("home")}
        />
      )}

      {showLogin && !token && (
        <Login
          setToken={(t) => {
            localStorage.setItem("token", t);
            setToken(t);
            setShowLogin(false);
          }}
        />
      )}

      {showRegister && !token && (
        <Register
          onRegistered={() => {
            alert("Registered! Now login.");
            setShowRegister(false);
            setShowLogin(true);
          }}
        />
      )}

      {page === 'home' && <h1 style={{ padding: 20 }}>Welcome to AirDlivers</h1>}
    </div>
  );
}

export default App;