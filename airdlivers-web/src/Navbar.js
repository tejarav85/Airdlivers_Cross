export default function Navbar({ token, openService, logout, openLogin, openRegister }) {
  return (
    <div style={{ padding: 10, borderBottom: "1px solid gray" }}>
      <b>AirDlivers</b>

      <span style={{ marginLeft: 20 }}>About</span>

      <span style={{ marginLeft: 20 }}>
        Services ▼
        <div style={{ marginTop: 5 }}>
          <button onClick={() => token ? openService("sender") : openLogin()}>
            Send Shipment
          </button>

          <button onClick={() => token ? openService("traveler") : openLogin()}>
            Travel with Shipment
          </button>

          <button onClick={() => token ? openService("my_services") : openLogin()}>
            📋 My Services
          </button>
        </div>
      </span>

      <span style={{ marginLeft: 20 }}>Contact</span>

      <span style={{ float: "right" }}>
        {token ? (
          <button onClick={logout}>Logout</button>
        ) : (
          <>
            <button onClick={openRegister}>Register</button>
            <button onClick={openLogin}>Login</button>
          </>
        )}
      </span>
    </div>
  );
}